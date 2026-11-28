#!/usr/bin/env python3
"""External TCP connect scan of one fleet host (tasks F1.2 and K1.2).

Run it from a machine outside the host, against the host's PUBLIC name, to see
which TCP ports the internet can reach. Compare the result with the public
surface in docs/fleet/CONTRACTS.md section 5.

  python3 -B scripts/fleet-external-scan.py --host <public name> \
      --expect 22,80,443 --out .state/reports/fleet/W1/F1.2

It is a plain connect scan at a bounded rate: no raw packets, no root, no
service probing. It only scans a host this project owns. The address and the
full port list go to the git-ignored evidence folder; the terminal gets
counts and the comparison only (PROTOCOL.md section 3).

A scan loses packets (too fast, or a path that drops in bursts) and then
reports open ports as filtered. So give it --canary ports that are known to
be open. The scan runs in chunks; the canaries are probed all through each
chunk with the same timeout as the scan itself. A chunk counts only if every
canary probe in it answered; otherwise the chunk is scanned again after a
pause. The run is reliable only if every chunk was accepted. A chunk that
never passed is named in the output ("unverifiedRanges"), so the next run can
scan only those ports.
Measured from fedora-lab on 2026-11-28: two unchunked full runs (200 and 40
parallel probes) each reported two open ports as filtered.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import socket
import sys
import time
from pathlib import Path


def parse_ports(text: str) -> list[int]:
    ports: set[int] = set()
    for part in text.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            low, high = part.split("-", 1)
            ports.update(range(int(low), int(high) + 1))
        else:
            ports.add(int(part))
    bad = [p for p in ports if not 1 <= p <= 65535]
    if bad:
        raise SystemExit(f"port out of range: {bad[0]}")
    return sorted(ports)


async def probe(address: str, family: int, port: int, timeout: float) -> str:
    """Return 'open', 'closed' (refused) or 'filtered' (no answer)."""
    loop = asyncio.get_running_loop()
    sock = socket.socket(family, socket.SOCK_STREAM)
    sock.setblocking(False)
    try:
        await asyncio.wait_for(loop.sock_connect(sock, (address, port)), timeout)
        return "open"
    except ConnectionRefusedError:
        return "closed"
    except (asyncio.TimeoutError, OSError):
        return "filtered"
    finally:
        sock.close()


async def watch_canaries(address: str, family: int, canaries: list[int],
                         stop: asyncio.Event, tally: dict[str, int]) -> None:
    """Probe known-open ports until told to stop; count how often they fail to answer."""
    while canaries and not stop.is_set():
        for port in canaries:
            tally["probes"] += 1
            if await probe(address, family, port, tally["timeout"]) != "open":
                tally["missed"] += 1
        await asyncio.sleep(0.5)


async def scan(address: str, family: int, ports: list[int], concurrency: int,
               timeout: float, retries: int, canaries: list[int] | None = None,
               tally: dict[str, int] | None = None) -> dict[int, str]:
    gate = asyncio.Semaphore(concurrency)
    result: dict[int, str] = {}
    stop = asyncio.Event()
    watcher = asyncio.create_task(
        watch_canaries(address, family, canaries or [], stop,
                       tally if tally is not None else {"probes": 0, "missed": 0, "timeout": timeout}))

    async def one(port: int) -> None:
        async with gate:
            state = "filtered"
            for _ in range(retries + 1):
                state = await probe(address, family, port, timeout)
                if state != "filtered":
                    break
            result[port] = state

    await asyncio.gather(*(one(p) for p in ports))
    stop.set()
    await watcher
    return result


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--host", required=True, help="public DNS name of the host")
    ap.add_argument("--ports", default="1-65535")
    ap.add_argument("--expect", default="", help="TCP ports that are meant to be public")
    ap.add_argument("--out", required=True, help="git-ignored evidence folder")
    ap.add_argument("--family", choices=["4", "6"], default="4")
    ap.add_argument("--canary", default="", help="ports known to be open, probed during the whole scan")
    ap.add_argument("--concurrency", type=int, default=40)
    ap.add_argument("--timeout", type=float, default=0.7)
    ap.add_argument("--retries", type=int, default=1)
    ap.add_argument("--chunk", type=int, default=400, help="ports per canary-checked chunk")
    ap.add_argument("--chunk-attempts", type=int, default=6)
    ap.add_argument("--label", default="scan")
    args = ap.parse_args()

    if not 1 <= args.concurrency <= 500:
        raise SystemExit("--concurrency must be 1..500 (keep the rate moderate)")
    family = socket.AF_INET if args.family == "4" else socket.AF_INET6
    try:
        infos = socket.getaddrinfo(args.host, None, family, socket.SOCK_STREAM)
    except socket.gaierror:
        print(f"no IPv{args.family} address for the host; nothing scanned")
        return 3
    address = infos[0][4][0]
    ports = parse_ports(args.ports)
    expect = set(parse_ports(args.expect)) if args.expect else set()

    started = time.time()
    canaries = parse_ports(args.canary) if args.canary else []
    states: dict[int, str] = {}
    total = {"probes": 0, "missed": 0}
    chunks = [ports[i:i + args.chunk] for i in range(0, len(ports), args.chunk)]
    rescans = 0
    unverified = 0
    unverified_ranges: list[str] = []
    for chunk in chunks:
        accepted = False
        seen_open: set[int] = set()
        for attempt in range(args.chunk_attempts):
            tally = {"probes": 0, "missed": 0, "timeout": args.timeout}
            part = asyncio.run(scan(address, family, chunk, args.concurrency, args.timeout, args.retries, canaries, tally))
            total["probes"] += tally["probes"]
            total["missed"] += tally["missed"]
            seen_open.update(p for p, state in part.items() if state == "open")  # an open answer is always true
            if canaries and tally["probes"] >= len(canaries) and tally["missed"] == 0:
                accepted = True
                break
            rescans += 1
            time.sleep(min(60, 10 * (attempt + 1)))  # let the path recover before trying again
        states.update(part)
        for port in seen_open:
            states[port] = "open"
        if not accepted:
            unverified += 1
            unverified_ranges.append(f"{chunk[0]}-{chunk[-1]}")
    tally = total
    reliable = bool(canaries) and unverified == 0
    seconds = round(time.time() - started, 1)

    open_ports = sorted(p for p, s in states.items() if s == "open")
    closed = sum(1 for s in states.values() if s == "closed")
    filtered = sum(1 for s in states.values() if s == "filtered")
    unexpected = sorted(set(open_ports) - expect)
    missing = sorted(expect - set(open_ports))

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    record = {
        "host": args.host, "address": address, "family": f"IPv{args.family}",
        "startedUtc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started)),
        "seconds": seconds, "portsScanned": len(ports),
        "method": (f"TCP connect, concurrency {args.concurrency}, timeout {args.timeout}s, retries {args.retries}, "
                   f"chunks of {args.chunk} accepted only with zero canary misses"),
        "open": open_ports, "closedCount": closed, "filteredCount": filtered,
        "expected": sorted(expect), "unexpectedOpen": unexpected, "expectedButNotOpen": missing,
        "canaryPorts": canaries, "canaryProbes": tally["probes"], "canaryMissed": tally["missed"],
        "chunks": len(chunks), "chunkRescans": rescans, "chunksNeverVerified": unverified,
        "unverifiedRanges": unverified_ranges,
        "reliable": reliable,
    }
    (out / f"{args.label}-ipv{args.family}.json").write_text(json.dumps(record, indent=2) + "\n")

    print(f"IPv{args.family}: scanned {len(ports)} TCP ports in {seconds}s; "
          f"open {len(open_ports)}, closed {closed}, filtered {filtered}")
    print(f"expected and open: {sorted(expect & set(open_ports))}")
    print(f"expected but not open: {missing}")
    print(f"unexpected open ports: {len(unexpected)} (list in the evidence file)")
    print(f"canary: {tally['missed']} missed of {tally['probes']} probes; {len(chunks)} chunks, "
          f"{rescans} rescans, {unverified} never verified; "
          f"{'reliable' if reliable else 'NOT RELIABLE (no canary, or chunks that never passed the canary check): do not use as proof'}")
    if unverified_ranges:
        print(f"scan these again with --ports: {','.join(unverified_ranges)}")
    if not reliable:
        return 2
    return 0 if not unexpected and not missing else 1


if __name__ == "__main__":
    sys.exit(main())
