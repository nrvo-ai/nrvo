import { describe, expect, it } from 'vitest';
import {
  appendToSection,
  layoutIssues,
  plainText,
  proseSeconds,
  wikiBlocks,
  wikiSections,
} from './knowledge.ts';

describe('appendToSection', () => {
  const source = '## Summary\nS.\n\n## Supports\n- a\n- b\n\n## Contradicts\nNone found.\n';
  it('appends at the end of a middle section, keeping the blank line', () => {
    expect(appendToSection(source, '## Supports', '- c')).toEqual({
      bodyMd: '## Summary\nS.\n\n## Supports\n- a\n- b\n- c\n\n## Contradicts\nNone found.\n',
    });
  });
  it('matches any level without #s, case-insensitively; the last section too', () => {
    expect(appendToSection(source, 'contradicts', '- x')).toEqual({
      bodyMd: '## Summary\nS.\n\n## Supports\n- a\n- b\n\n## Contradicts\nNone found.\n- x\n',
    });
  });
  it('refuses a missing heading, a wrong level and an ambiguous one', () => {
    expect(appendToSection(source, '## Claims', '- c')).toEqual({
      error: expect.stringContaining('no such heading (its headings: ## Summary, ## Supports'),
    });
    expect('error' in appendToSection(source, '### Supports', '- c')).toBe(true);
    expect(appendToSection('## A\n### X\n## B\n### X', 'X', '-')).toEqual({
      error: expect.stringContaining('matches 2 headings'),
    });
  });
  it('ignores headings inside code fences and includes subsections', () => {
    const body = '## Claims\n- a\n### Sub\n- s\n```\n## Notes\n```\n\n## Notes\nn';
    expect(appendToSection(body, '## Claims', '- b')).toEqual({
      bodyMd: '## Claims\n- a\n### Sub\n- s\n```\n## Notes\n```\n- b\n\n## Notes\nn',
    });
  });
});

const page = `Opening paragraph about [[Joe DeRosa]] [00:01:00](@60-90).

## Rundown

### Pig Talk letters

- Joe reads a letter from [[Pig Talk|a pig]] [VAH_0006 00:20:00](/sessions/ses_b/?t=1200&to=1260)
  and laughs [@1300-1310].
- **Second** item without citations.

| Ep | Summary |
|----|---------|
| [[VAH_0002]] | Flight Log debuts [00:17:22](@ses_c:1042-1100) |

\`\`\`
[[Not a link]] [x](@1-2)
\`\`\`

## Best moments
A quote: *"never again"* [01:00:00](@3600-3610).`;

describe('wikiBlocks', () => {
  const blocks = wikiBlocks(page, 'ses_a');

  it('splits paragraphs, list items and table rows under their headings, skipping code', () => {
    expect(blocks.map((b) => [b.headings.join(' › '), b.text])).toEqual([
      ['', 'Opening paragraph about Joe DeRosa 00:01:00.'],
      ['Rundown › Pig Talk letters', 'Joe reads a letter from a pig VAH_0006 00:20:00 and laughs.'],
      ['Rundown › Pig Talk letters', 'Second item without citations.'],
      ['Rundown › Pig Talk letters', 'Ep · Summary'],
      ['Rundown › Pig Talk letters', 'VAH_0002 · Flight Log debuts 00:17:22'],
      ['Best moments', 'A quote: "never again" 01:00:00.'],
    ]);
  });

  it('keeps each block’s citations (short forms resolved to the page session) and links', () => {
    expect(blocks[1]!.citations).toEqual([
      { sessionId: 'ses_b', startSec: 1200, endSec: 1260, label: 'VAH_0006 00:20:00' },
      { sessionId: 'ses_a', startSec: 1300, endSec: 1310, label: '' },
    ]);
    expect(blocks[1]!.links).toEqual(['Pig Talk']);
    expect(blocks[4]!.citations[0]).toMatchObject({ sessionId: 'ses_c', startSec: 1042 });
    expect(blocks[4]!.links).toEqual(['VAH_0002']);
    expect(blocks.flatMap((b) => b.links)).not.toContain('Not a link');
  });
});

describe('claims', () => {
  it('gives each citation of a block its own sentence and links', () => {
    const [block] = wikiBlocks(
      'Submissions go to [[Inbox]] [a](@1-2). [[Carly]] reads one [b](@3-4); Joe answers [c](@5-6). [d](@7-8)',
      'ses_a',
    );
    expect(block!.claims.map((c) => [c.citation.startSec, c.text, c.links])).toEqual([
      [1, 'Submissions go to Inbox', ['Inbox']],
      [3, 'Carly reads one', ['Carly']],
      [5, 'Joe answers', []],
      // A citation opening its sentence takes the previous one.
      [7, 'Joe answers', []],
    ]);
    expect(plainText('x [a](@1-2) y', { citations: false })).toBe('x y');
    // Sentence ends inside a quotation don't cut the claim down to the quote's last sentence.
    const [quoted] = wikiBlocks(
      'Tom Segura proposes it: "Like, after talking to Drew a bunch. Let\'s do some coke." [e](@9-10) Bert Kreischer agrees: \u201cYes! Jocko\u2019s footsteps.\u201d [f](@11-12)',
      'ses_a',
    );
    expect(quoted!.claims.map((c) => c.text)).toEqual([
      'Tom Segura proposes it: "Like, after talking to Drew a bunch. Let\'s do some coke."',
      'Bert Kreischer agrees: \u201cYes! Jocko\u2019s footsteps.\u201d',
    ]);
    // Abbreviations, initials and a lowercase word after a stop start no claim; a sentence that
    // holds only links takes the previous one's words (its own links still tag it).
    const [abbr] = wikiBlocks(
      [
        'Tom calls Dr. Drew about Ep. 29 [a](@1-2).',
        'J. Edgar Hoover vs. the FBI [b](@3-4).',
        'Tom jokes "Adele, do you want Bert?" [[Tom Segura]] [c](@5-6);',
        '[[Bert Kreischer]] [d](@7-8).',
        '"Really?" he asked [e](@9-10).',
      ].join(' '),
      'ses_a',
    );
    expect(abbr!.claims.map((c) => [c.text, c.links])).toEqual([
      ['Tom calls Dr. Drew about Ep. 29', []],
      ['J. Edgar Hoover vs. the FBI', []],
      ['Tom jokes "Adele, do you want Bert?" Tom Segura', ['Tom Segura']],
      ['Tom jokes "Adele, do you want Bert?" Tom Segura; Bert Kreischer', ['Bert Kreischer']],
      ['"Really?" he asked', []],
    ]);
    // A capitalised word after a stop still starts one, a link included.
    const [split] = wikiBlocks(
      'In Vermont. [[Tom Segura]] laughs [a](@1-2). No. Then more [b](@3-4)',
      'ses_a',
    );
    expect(split!.claims.map((c) => c.text)).toEqual(['Tom Segura laughs', 'Then more']);
  });
});

describe('proseSeconds', () => {
  it('finds raw seconds in prose, not years, units, addresses or citations', () => {
    expect(
      proseSeconds(
        'Invited at 987 and back to it at 5577 and 6182 [a](@987-1004). From 1525 on; at 160 to 180 pounds; at 151 1st Avenue; at 4000 dollars; lived to around 100; stared at 160 students; see [b](@ses_x:5577-5600).',
      ),
    ).toEqual([expect.stringContaining('at 987'), expect.stringContaining('at 5577 and 6182')]);
  });
});

describe('table cells', () => {
  it('describes a row citation by its whole cell, or the nearest cell with words', () => {
    const blocks = wikiBlocks(
      '| [[Ep 29]] | Adele talk; then college stories. And a pork rind | [YBT 29](@1-2) |\n| x | Quiz; answers [a](@3-4) | later |',
      'ses_a',
    );
    expect(blocks.map((b) => b.claims[0]!.text)).toEqual([
      'Adele talk; then college stories. And a pork rind',
      'Quiz; answers',
    ]);
  });
});

describe('heading citations', () => {
  it('makes a citing heading a block of its own, under itself', () => {
    const blocks = wikiBlocks(
      '## The quit [00:33:56](@2036-2200)\n[[Bert]] quits [a](@2040-2050).\n\n## Plain\nText.',
      'ses_a',
    );
    expect(blocks.map((b) => [b.headings, b.text, b.citations.length])).toEqual([
      [['The quit 00:33:56'], 'The quit 00:33:56', 1],
      [['The quit 00:33:56'], 'Bert quits a.', 1],
      [['Plain'], 'Text.', 0],
    ]);
  });
});

describe('claims at scale', () => {
  it('does not split sentences inside citation labels', () => {
    const [block] = wikiBlocks(
      'Joe answers a letter [Ep. 1 00:01:00](@1-2). [Ep. 2 00:03:00](@3-4)',
      's',
    );
    expect(block!.claims.map((c) => c.text)).toEqual([
      'Joe answers a letter',
      'Joe answers a letter',
    ]);
  });

  it('never starts a long claim inside a citation', () => {
    const items = Array.from(
      { length: 30 },
      (_, i) => `"line ${i}" in VAH_${i} [VAH_${i} 00:01:00](@ses_abc:${i * 10}.5-${i * 10 + 9}.5)`,
    ).join(', ');
    const [block] = wikiBlocks(`Joe says ${items}.`, 's');
    for (const c of block!.claims) expect(c.text).not.toMatch(/ses_|\d\.\d-|\]\(|^\S*\)/);
  });

  it('stays fast on blocks with thousands of citations', () => {
    const cites = (n: number, sep: string) =>
      Array.from({ length: n }, (_, i) => `[${i}](@${i}-${i + 1})`).join(sep);
    const t = Date.now();
    expect(wikiBlocks(`Every mention: ${cites(3000, '; ')}`, 's')[0]!.claims).toHaveLength(3000);
    wikiBlocks(cites(3000, '. '), 's');
    wikiBlocks(`Mentions ${cites(1500, ', ')}`, 's');
    plainText(' _a'.repeat(33000));
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe('wikiSections', () => {
  it('splits at every heading and keeps the heading path', () => {
    const sections = wikiSections(page, 'ses_a');
    expect(sections.map((s) => s.headings.join(' › '))).toEqual([
      '',
      'Rundown › Pig Talk letters',
      'Best moments',
    ]);
    expect(sections[1]!.citations).toHaveLength(3);
    expect(sections[1]!.markdown).toContain('[[Not a link]]');
    expect(sections[1]!.links).toEqual(['Pig Talk', 'VAH_0002']);
  });
});

describe('plainText', () => {
  it('drops markup but keeps words', () => {
    expect(plainText('**Bold** _it_ `code` [[A\\|b]] [label](https://x.y) > q')).toBe(
      'Bold it code b label > q',
    );
  });
});

describe('layoutIssues', () => {
  const recap = `**Show:** [[YMH]] · **Episode:** 884

## Summary
Sam Tripoli is back, and it is a loose one.

## Main stories
### Robbed twice in one day [00:10:00](@600-640)
[[Sam Tripoli]] tells it [00:10:05](@605-650).

## Iconic moments
- **Same hooker** — [[Sam Tripoli]]: "She robbed me twice. Same day!" [00:11:00](@660-668)

## Also in this episode
- [00:20:00](@1200-1230) **Ads.** [[Tom Segura]] reads one.
`;
  it('passes a page in the layout and ignores question pages', () => {
    expect(layoutIssues(recap, 'session', 'ses_x')).toEqual([]);
    expect(layoutIssues('Just an answer.', 'question')).toEqual([]);
  });
  it('names missing sections, loose text and a cited summary', () => {
    const issues = layoutIssues(
      `Opening line.\n\n## Summary\nA [0:01](@1-2) and B [0:03](@3-4).\n\n## Appearances\n- x [0:05](@5-6)\n`,
      'person',
      'ses_x',
    );
    expect(issues).toContain('missing section "## Iconic moments"');
    expect(issues.some((i) => i.startsWith('text above "## Summary"'))).toBe(true);
    expect(issues.some((i) => i.startsWith('"## Summary" cites 2'))).toBe(true);
  });
  it('checks each iconic moment line', () => {
    const bad = recap.replace(
      '- **Same hooker**',
      '- "She robbed me twice." Sam says [0:09](@540-560)\n- **Too long** — Sam: "x" [0:20](@1200-1400)\n- **Same hooker**',
    );
    const issues = layoutIssues(bad, 'session', 'ses_x');
    expect(issues[0]).toMatch(/^Iconic moments item not in the form/);
    expect(issues[1]).toMatch(/^Iconic moments citation spans 200 s/);
    expect(issues).toHaveLength(2);
  });
  it('wants the sections in order', () => {
    const swapped = recap
      .replace('## Main stories', '## Tmp')
      .replace('## Iconic moments', '## Main stories')
      .replace('## Tmp', '## Iconic moments');
    expect(
      layoutIssues(swapped, 'session', 'ses_x').some((i) => i.startsWith('sections out of order')),
    ).toBe(true);
  });
});
