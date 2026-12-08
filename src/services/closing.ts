// v2.25.0 — where "Closing" comes from: Streak pipeline "GC Pipeline", stage "8. Closing" (key 5015).
// Live read needs STREAK_API_KEY (optional env, NOT set yet — needs Olivier's OK/Charles). Until then a
// dated snapshot of the stage is used and the UI says so. Read-only.
import type { ClosingCompany } from './quotes';

export const STREAK_PIPELINE_KEY = 'agxzfm1haWxmb29nYWVyNwsSDE9yZ2FuaXphdGlvbiIQb2F0dGlhQGdtYWlsLmNvbQwLEghXb3JrZmxvdxiAgICAwLWbCgw';
export const CLOSING_STAGE_KEY = '5015';
export const CLOSING_SNAPSHOT_DATE = '2026-12-08';
const BOX = (k: string) => `https://www.streak.com/a/boxes/${k}`;
export const CLOSING_SNAPSHOT: ClosingCompany[] = [
  { name: 'Phytokana Ingredients Inc.', owner: 'Juliana R', url: BOX('agxzfm1haWxmb29nYWVyMwsSDE9yZ2FuaXphdGlvbiIQb2F0dGlhQGdtYWlsLmNvbQwLEgRDYXNlGICAldyj0agLDA') },
  { name: 'Ansana', owner: 'Juliana R', url: BOX('agxzfm1haWxmb29nYWVyMwsSDE9yZ2FuaXphdGlvbiIQb2F0dGlhQGdtYWlsLmNvbQwLEgRDYXNlGICAldzqpL8LDA') },
  { name: 'ImaageQ Corp', owner: 'Olivier A', url: BOX('agxzfm1haWxmb29nYWVyMwsSDE9yZ2FuaXphdGlvbiIQb2F0dGlhQGdtYWlsLmNvbQwLEgRDYXNlGICA5a__57IIDA') },
  { name: 'DLOC Biosystems', owner: 'Aina R', url: BOX('agxzfm1haWxmb29nYWVyMwsSDE9yZ2FuaXphdGlvbiIQb2F0dGlhQGdtYWlsLmNvbQwLEgRDYXNlGICA5bqairgKDA') },
  { name: 'DUKE Analytics', owner: 'Aina R, Juliana R', url: BOX('agxzfm1haWxmb29nYWVyMwsSDE9yZ2FuaXphdGlvbiIQb2F0dGlhQGdtYWlsLmNvbQwLEgRDYXNlGICAlbzflp4LDA') },
  { name: 'Smartone', url: BOX('agxzfm1haWxmb29nYWVyMwsSDE9yZ2FuaXphdGlvbiIQb2F0dGlhQGdtYWlsLmNvbQwLEgRDYXNlGICAhdXmiLQLDA') },
];

export async function loadClosing(env: { STREAK_API_KEY?: string } | undefined, fetchFn: typeof fetch = fetch):
  Promise<{ companies: ClosingCompany[]; source: 'streak-live' | 'snapshot'; asOf: string; note?: string }> {
  const key = env?.STREAK_API_KEY;
  if (key) {
    try {
      const r = await fetchFn(`https://api.streak.com/api/v1/pipelines/${STREAK_PIPELINE_KEY}/boxes`, { headers: { Authorization: 'Basic ' + btoa(key + ':'), Accept: 'application/json' } });
      if (!r.ok) throw new Error('Streak HTTP ' + r.status);
      const boxes: any[] = await r.json();
      const companies = boxes.filter((b) => String(b.stageKey) === CLOSING_STAGE_KEY).map((b) => ({ name: String(b.name || ''), url: b.boxKey ? BOX(b.boxKey) : undefined })).filter((c) => c.name);
      return { companies, source: 'streak-live', asOf: new Date().toISOString().slice(0, 10) };
    } catch (e: any) {
      return { companies: CLOSING_SNAPSHOT, source: 'snapshot', asOf: CLOSING_SNAPSHOT_DATE, note: 'Live Streak read failed (' + (e.message || 'error') + '); showing snapshot.' };
    }
  }
  return { companies: CLOSING_SNAPSHOT, source: 'snapshot', asOf: CLOSING_SNAPSHOT_DATE };
}
