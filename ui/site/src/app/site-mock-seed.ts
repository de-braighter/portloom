import { BrowserMockAdapter, type OpenApiDocument } from '@portloom/client-core';

export interface SiteSummaryData {
  backendPrimitives: number;
  uiPrimitives: number;
  e2eChecks: number;
  traditionalLoc: number;
  traditionalFiles: number;
  portloomLines: number;
  pureFunctions: number;
  schemasCount: number;
}

export const SITE_SUMMARY: SiteSummaryData = {
  backendPrimitives: 4,
  uiPrimitives: 4,
  e2eChecks: 21,
  traditionalLoc: 4500,
  traditionalFiles: 38,
  portloomLines: 150,
  pureFunctions: 3,
  schemasCount: 4,
};

export function createSiteMockAdapter(openApi: OpenApiDocument): BrowserMockAdapter {
  const adapter = new BrowserMockAdapter({
    openApi,
    seed: {
      SiteSummaryDto: [{ ...SITE_SUMMARY }],
      FeedbackReceiptDto: [],
    },
  });

  adapter.registerHandler('getSiteSummary', () => ({
    status: 200,
    data: { ...SITE_SUMMARY },
  }));

  adapter.registerHandler('submitSiteFeedback', ({ request }) => {
    const body = (request.body ?? {}) as { topic?: string };
    const receipt = {
      receiptId: `PL-${Math.floor(1000 + Math.random() * 9000)}`,
      topic: body.topic ?? 'DOCUMENTATION',
      receivedAt: new Date().toISOString(),
    };
    adapter.getCollection('FeedbackReceiptDto').push({ data: receipt, version: 1 });
    return {
      status: 201,
      data: receipt,
    };
  });

  return adapter;
}
