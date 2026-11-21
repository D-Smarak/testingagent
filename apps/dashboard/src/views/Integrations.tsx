import React from 'react';
import {Badge, Scroll} from '../components.tsx';

export function Integrations({data}: {data: any}) {
  return (
    <section>
      <h1>Integration readiness</h1>
      <p>A pass means the tool was exercised; availability alone does not count.</p>
      <Scroll>
        <table><thead><tr><th>Tool</th><th>Status</th><th>Evidence</th></tr></thead>
          <tbody>{data.integrations.map((i: any) => <tr key={i.tool}><td>{i.tool}</td><td><Badge value={i.status} /></td><td><details><summary>{i.result.summary || 'Details'}</summary><pre>{JSON.stringify(i.result, null, 2)}</pre></details></td></tr>)}</tbody>
        </table>
      </Scroll>
      {!data.integrations.length && <p>Verification results will appear here.</p>}
    </section>
  );
}
