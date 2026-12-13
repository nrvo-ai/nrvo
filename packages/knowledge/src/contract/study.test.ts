import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { knowledgeOpInputs, knowledgeOpInputsFor, WIKI_KINDS } from './ops.ts';
import {
  claimRefs,
  crowdedClaims,
  docCitations,
  longQuotes,
  parseClaims,
  quoteTooLong,
  skillIssues,
  withoutFragment,
} from './study.ts';
import { wikiCitations, wikiLinkTargets } from './wikiLinks.ts';

describe('AutoLogger identity', () => {
  it('knowledgeOpInputsFor(AutoLogger kinds) is the very same catalog', () => {
    expect(knowledgeOpInputsFor(WIKI_KINDS)).toBe(knowledgeOpInputs);
    expect(knowledgeOpInputsFor([...WIKI_KINDS])).toBe(knowledgeOpInputs);
  });
  it('other kinds change only the kind enums and variant fields, and keep the refinements', () => {
    const s = knowledgeOpInputsFor(['practice', 'skill']);
    const upsert = s['wiki.upsert'];
    expect(upsert.safeParse({ showId: 'c', kind: 'skill', title: 'T', bodyMd: 'x' }).success).toBe(
      true,
    );
    expect(upsert.safeParse({ showId: 'c', kind: 'person', title: 'T', bodyMd: 'x' }).success).toBe(
      false,
    );
    // exactly one of showId / teamId still holds
    expect(
      upsert.safeParse({ showId: 'c', teamId: 't', kind: 'skill', title: 'T', bodyMd: 'x' })
        .success,
    ).toBe(false);
    const before = JSON.stringify(z.toJSONSchema(knowledgeOpInputs['wiki.delete']));
    expect(JSON.stringify(z.toJSONSchema(s['wiki.delete']))).toBe(before);
    // wiki.get gains only `claims` (Study's claim lines).
    const keys = (o: unknown) => Object.keys((o as z.ZodObject<z.ZodRawShape>).shape).sort();
    expect(keys(s['wiki.get'])).toEqual([...keys(knowledgeOpInputs['wiki.get']), 'claims'].sort());
  });
  it('doc citations and claim fragments are not AutoLogger citations', () => {
    const body = 'See [the docs](@doc:doc_1#"retry with backoff") and [[Retries#claim-2]].';
    expect(wikiCitations(body)).toEqual([]);
    expect(wikiLinkTargets(body)).toEqual(['Retries#claim-2']);
  });
});

describe('doc citations', () => {
  it('parses quote, context and label; skips code', () => {
    const body =
      'A [Anthropic](@doc:doc_ab-1#"use exponential backoff" before="always" after="on 529") x `[c](@doc:d#"q")`';
    const [c, ...rest] = docCitations(body);
    expect(rest).toEqual([]);
    expect(c).toMatchObject({
      docId: 'doc_ab-1',
      exact: 'use exponential backoff',
      prefix: 'always',
      suffix: 'on 529',
      label: 'Anthropic',
    });
    expect(body.slice(c!.start, c!.end)).toMatch(/^\[Anthropic\]/);
  });
  it('flags long quotes', () => {
    expect(quoteTooLong('one. two. three.')).toBe(true);
    expect(quoteTooLong('short and sweet.')).toBe(false);
    expect(quoteTooLong(Array.from({ length: 51 }, () => 'w').join(' '))).toBe(true);
    expect(longQuotes('> first sentence. second sentence. third sentence.')).toHaveLength(1);
    expect(longQuotes('> one line, fine.')).toEqual([]);
  });
});

describe('claims', () => {
  const body = [
    '## Summary',
    'x',
    '## Claims',
    '- Retry 529s with backoff — status: consensus; applies: Claude API 2026; checked: 2026-11-02; tags: cost, latency; [docs](@doc:d1#"retry") [blog](@doc:d2#"backoff")',
    '- Old advice {#claim-7} — status: superseded; checked: 2025-01-01; [x](@doc:d3#"q")',
    '- Missing meta [x](@doc:d1#"q")',
    '- Bad — status: maybe; checked: soon',
    '## Notes',
    '- not a claim — status: consensus; checked: 2026-01-01; [x](@doc:d1#"q")',
  ].join('\n');
  it('parses items, anchors and fields', () => {
    const cs = parseClaims(body);
    expect(cs.map((c) => c.anchor)).toEqual(['claim-1', 'claim-7', 'claim-3', 'claim-4']);
    expect(cs[0]).toMatchObject({
      text: 'Retry 529s with backoff',
      status: 'consensus',
      applies: 'Claude API 2026',
      checked: '2026-11-02',
      tags: ['cost', 'latency'],
      docIds: ['d1', 'd2'],
      problems: [],
    });
    expect(cs[1]!.status).toBe('superseded');
    expect(cs[2]!.problems).toContain('no "— status: …" after the claim');
    expect(cs[3]!.problems).toEqual(
      expect.arrayContaining([
        'status must be consensus, contested, superseded',
        'checked must be a date, YYYY-MM-DD',
        'no citation',
      ]),
    );
  });
  it('reads [[Page#claim-N]] links', () => {
    expect(claimRefs('a [[Retries#claim-2]] b [[Plain]] [[X#claim-3|see]]')).toEqual([
      { target: 'Retries', anchor: 'claim-2' },
      { target: 'X', anchor: 'claim-3' },
    ]);
    expect(withoutFragment('Retries#claim-2')).toBe('Retries');
  });
});

describe('skill pages', () => {
  const good = [
    '---',
    'name: retry-calls',
    'description: Use when calling the Claude API from a service.',
    'allowed-tools: Read, Bash(npm test:*)',
    '---',
    '## Instructions',
    '- Retry 529 and 429 with exponential backoff [[Retries#claim-1]].',
    '## Evals',
    '- a case',
    '## Security review',
    '- No tool writes files.',
    '## Versions',
    '- Claude API 2026-11',
    '## Notes',
    '- Retries add latency and cost: cap them.',
  ].join('\n');
  const claims = new Map([
    ['Retries#claim-1', { status: 'consensus', tags: ['cost', 'latency'] }],
    ['Retries#claim-2', { status: 'superseded', tags: [] }],
  ]);
  const lookup = (t: string, a: string) => claims.get(`${t}#${a}`) ?? null;

  it('passes a traced, pinned, least-privilege skill', () => {
    expect(skillIssues(good, 'skill', lookup)).toEqual([]);
  });
  it('fails each app-side gate', () => {
    const bad = good
      .replace('allowed-tools: Read, Bash(npm test:*)', 'allowed-tools: Read, Bash, Write')
      .replace('[[Retries#claim-1]].', '[[Retries#claim-2]].\n- Uncited step.\n- [[Nope#claim-9]]')
      .replace('## Versions\n- Claude API 2026-11\n', '## Versions\n')
      .replace('- Retries add latency and cost: cap them.', '- fine.')
      .replace('- a case', '> one. two. three. four.');
    const gates = skillIssues(bad, 'skill', lookup).map((i) => i.gate);
    expect(gates).toEqual(
      expect.arrayContaining(['traceability', 'versions', 'privilege', 'copyright']),
    );
    expect(gates.filter((g) => g === 'privilege')).toHaveLength(2); // Bash and Write
    // cost: only claims that are cited and live count; claim-2 is superseded → no cost check
    const costly = good.replace('- Retries add latency and cost: cap them.', '- fine.');
    expect(skillIssues(costly, 'skill', lookup).map((i) => i.gate)).toEqual(['cost', 'cost']);
  });
  it('agents list tools under `tools`', () => {
    const agent = good.replace('allowed-tools:', 'tools:');
    expect(skillIssues(agent, 'agent', lookup)).toEqual([]);
    expect(skillIssues(good, 'agent', lookup).map((i) => i.gate)).toEqual(['privilege']);
  });
});

describe('crowdedClaims', () => {
  const cite = (n: number) => `[s${n}](@doc:doc_${n}#"quote ${n}")`;
  it('lists claims over 3 citations only', () => {
    const body = `## Claims\n- Three is fine — status: consensus; checked: 2026-12-01; ${cite(1)} ${cite(2)} ${cite(3)}\n- Four is not {#claim-7} — status: consensus; checked: 2026-12-01; ${cite(1)} ${cite(2)} ${cite(3)} ${cite(4)}\n`;
    expect(crowdedClaims(body)).toEqual([{ anchor: 'claim-7', text: 'Four is not', citations: 4 }]);
  });
});
