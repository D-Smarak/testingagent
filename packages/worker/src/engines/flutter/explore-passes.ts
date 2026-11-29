/**
 * Routes the adaptability pass may jump to with a plain `go(route)`: never `/unknown`, never a path-parameter
 * pattern, and (W10 X0.2) never a route the app entered with an `extra` argument object — a plain jump rebuilds it
 * without its argument, which crashes the screen and would be reported as a defect the explorer caused itself.
 */
export function adaptabilityCandidateRoutes(visited: Iterable<string>, routesWithArgs: ReadonlySet<string>): string[] {
  return [...visited].filter(r => r !== '/unknown' && !r.includes(':') && !routesWithArgs.has(r)).slice(0, 8);
}
