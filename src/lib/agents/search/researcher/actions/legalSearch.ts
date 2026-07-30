import z from 'zod';
import { ResearchAction } from '../../types';
import LegalStore from '@/lib/legal/store';
import { SearchResultsResearchBlock } from '@/lib/types';

const schema = z.object({
  queries: z
    .array(z.string())
    .describe(
      'A list of search queries to search the Competition Appeal Tribunal (CAT) knowledge base. Can be a maximum of 3 queries. Use precise legal terminology.',
    ),
});

const speedModePrompt = `
Use this tool to search the Competition Appeal Tribunal (CAT) knowledge base at catribunal.org.uk. This includes all judgments, decisions, rulings, orders, transcripts, rules of procedure, practice directions, and case documents from the UK Competition Appeal Tribunal.

You are in speed mode, so you only get one search call. Make your queries count — use precise legal terminology and case-specific keywords.

Your queries should use specific legal terms, case names, legislation references, or subject matter keywords.

For example:
- "collective proceedings opt-out damages" rather than "group cases"
- "interchange fees Mastercard Visa" rather than "card payments"
- "Competition Act 1998 section 47A" rather than "competition law claims"
- "BT Ofcom price control" rather than "telecoms regulation"

You MUST use this tool whenever the user asks about CAT cases, competition law proceedings, or tribunal matters.
`;

const balancedModePrompt = `
Use this tool to search the Competition Appeal Tribunal (CAT) knowledge base at catribunal.org.uk. This includes all judgments, decisions, rulings, orders, transcripts, rules of procedure, practice directions, and case documents from the UK Competition Appeal Tribunal.

You can call this tool multiple times to gather comprehensive information. Start with broader queries and then refine:

1. First search with key legal concepts or case names
2. Then narrow down to specific issues, dates, or procedural points
3. Cross-reference with related cases or statutory provisions

Your queries should use specific legal terms, case names, legislation references, or subject matter keywords.

For example:
- "collective proceedings opt-out damages" rather than "group cases"
- "interchange fees Mastercard Visa" rather than "card payments"
- "Competition Act 1998 section 47A" rather than "competition law claims"

You MUST use this tool whenever the user asks about CAT cases, competition law proceedings, or tribunal matters.
`;

const qualityModePrompt = `
Use this tool to search the Competition Appeal Tribunal (CAT) knowledge base at catribunal.org.uk. This includes all judgments, decisions, rulings, orders, transcripts, rules of procedure, practice directions, and case documents from the UK Competition Appeal Tribunal.

You MUST call this tool multiple times to conduct thorough legal research. Follow a structured research approach:

1. Start with the main legal issue or case name
2. Search for related precedents and cross-referenced cases
3. Look up relevant statutory provisions and rules of procedure
4. Search for procedural history and orders
5. Find any related guidance or practice directions

Never stop before at least 3-4 iterations of searches unless the query is trivially simple.

Your queries should use specific legal terms, case names, legislation references, or subject matter keywords.

You MUST use this tool whenever the user asks about CAT cases, competition law proceedings, or tribunal matters.
`;

const legalSearchAction: ResearchAction<typeof schema> = {
  name: 'legal_search',
  schema,
  getToolDescription: () =>
    'Use this tool to search the Competition Appeal Tribunal (CAT) knowledge base including judgments, decisions, orders, transcripts, rules, and practice directions from catribunal.org.uk. Provide up to 3 queries using precise legal terminology.',
  getDescription: (config) => {
    switch (config.mode) {
      case 'speed':
        return speedModePrompt;
      case 'balanced':
        return balancedModePrompt;
      case 'quality':
        return qualityModePrompt;
      default:
        return speedModePrompt;
    }
  },
  // Gate on the classifier's legalSearch signal (like academic/social search)
  // so non-legal queries don't waste researcher iterations on the CAT index,
  // but fail open if the field is ever absent from a classifier response.
  enabled: (config) =>
    config.sources.includes('legal') &&
    config.classification.classification.skipSearch === false &&
    config.classification.classification.legalSearch !== false,
  execute: async (input, additionalConfig) => {
    input.queries = input.queries.slice(0, 3);

    const researchBlock = additionalConfig.session.getBlock(
      additionalConfig.researchBlockId,
    );

    if (researchBlock && researchBlock.type === 'research') {
      researchBlock.data.subSteps.push({
        id: crypto.randomUUID(),
        type: 'searching',
        searching: input.queries.map((q) => `[CAT] ${q}`),
      });

      additionalConfig.session.updateBlock(additionalConfig.researchBlockId, [
        {
          op: 'replace',
          path: '/data/subSteps',
          value: researchBlock.data.subSteps,
        },
      ]);
    }

    const legalStore = await LegalStore.getInstance(additionalConfig.embedding);

    if (!legalStore) {
      return {
        type: 'search_results',
        results: [
          {
            content:
              'The Competition Appeal Tribunal document index has not been built yet, so no CAT documents could be searched. The user should open Settings > Legal Research and run the crawler to index catribunal.org.uk. Report this to the user rather than citing this notice as a source.',
            metadata: {
              title: 'Legal index not built',
              url: 'https://www.catribunal.org.uk',
            },
          },
        ],
      };
    }

    const { results, dimMismatch } = await legalStore.query(input.queries, 15);

    if (dimMismatch) {
      return {
        type: 'search_results',
        results: [
          {
            content:
              'The legal index was built with a different embedding model than the one currently selected, so it cannot be searched. The user should either switch back to the embedding model used for the crawl or rebuild the index from Settings > Legal Research. Report this to the user rather than citing this notice as a source.',
            metadata: {
              title: 'Legal index incompatible with current embedding model',
              url: 'https://www.catribunal.org.uk',
            },
          },
        ],
      };
    }

    if (researchBlock && researchBlock.type === 'research') {
      researchBlock.data.subSteps.push({
        id: crypto.randomUUID(),
        type: 'search_results',
        reading: results,
      } as SearchResultsResearchBlock);

      additionalConfig.session.updateBlock(additionalConfig.researchBlockId, [
        {
          op: 'replace',
          path: '/data/subSteps',
          value: researchBlock.data.subSteps,
        },
      ]);
    }

    return {
      type: 'search_results',
      results,
    };
  },
};

export default legalSearchAction;
