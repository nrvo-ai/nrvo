import { describe, expect, it } from 'vitest';
import { normTitle } from '../contract/index.ts';
import { layerNames, linkNormOf, namesOf, uniqueAcross } from './names.ts';

describe('link resolution across a team', () => {
  it('a space page link: own pages win, then the team wiki, then a name one other space uses', () => {
    const own = namesOf([{ id: 'p1', title: 'Kafka', aliases: [] }]);
    const team = namesOf([{ id: 't1', title: 'Kafka', aliases: ['Queues'] }]);
    const across = uniqueAcross(
      new Map([
        [
          's2',
          [
            { id: 'q1', title: 'Queues', aliases: [] },
            { id: 'q2', title: 'Flink', aliases: [] },
          ],
        ],
      ]),
    );
    const n = layerNames({ own, team, across, isTeam: false });
    expect(n.get('kafka')).toBe('p1');
    expect(n.get('queues')).toBe('t1');
    expect(n.get('flink')).toBe('q2');
  });

  it('a team page link: the team wiki wins, then a name one space uses', () => {
    const own = namesOf([{ id: 't1', title: 'Kafka', aliases: [] }]);
    const across = uniqueAcross(
      new Map([['s1', [{ id: 'a', title: 'Kafka', aliases: ['Flink'] }]]]),
    );
    const n = layerNames({ own, team: new Map(), across, isTeam: true });
    expect(n.get('kafka')).toBe('t1');
    expect(n.get('flink')).toBe('a');
  });

  it('a name two spaces use is ambiguous: it resolves for neither the team nor a third space', () => {
    const across = uniqueAcross(
      new Map([
        ['s1', [{ id: 'a', title: 'Kafka', aliases: [] }]],
        ['s2', [{ id: 'b', title: 'Kafka', aliases: [] }]],
      ]),
    );
    expect(across.has('kafka')).toBe(false);
  });

  it('titles win over aliases within one wiki', () => {
    const n = namesOf([
      { id: 'x', title: 'A', aliases: ['B'] },
      { id: 'y', title: 'B', aliases: [] },
    ]);
    expect(n.get('b')).toBe('y');
  });

  it('linkNormOf drops a claim anchor only with Study extensions', () => {
    expect(linkNormOf('Kafka#claim-3', true)).toBe('kafka');
    expect(linkNormOf('Kafka#claim-3', false)).toBe(normTitle('Kafka#claim-3'));
  });
});
