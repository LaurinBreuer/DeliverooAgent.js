/**
 * Zarys na challenge 2. Executor tego nie importuje i nie czeka na odpowiedź.
 * Ruch zostaje lokalny (Dijkstra, 20–50 ms). LLM dostaje skrót przekonań
 * i może oddać jeden cel wysokiego poziomu, nigdy kierunek na następne pole.
 *
 * Serwer ASA, tylko z VPN UniTN:
 *   LITELLM_BASE_URL=https://llm.bears.disi.unitn.it
 *   LITELLM_API_KEY=        (w .env, git to ignoruje)
 *   LITELLM_MODEL=qwen3.8
 *
 * Późniejsze wpięcie: osobny timer (sekundy, nie slocie ruchu) woła ask()
 * i podmienia id intencji, jeśli mind właśnie nie niesie paczki na dostawę.
 */

const BASE = () => (process.env.LITELLM_BASE_URL || "https://llm.bears.disi.unitn.it").replace(/\/$/, "");

export function llmConfigured() {
  return Boolean(process.env.LITELLM_API_KEY);
}

export async function ask(snapshot) {
  const key = process.env.LITELLM_API_KEY;
  if (!key) return null;
  const res = await fetch(`${BASE()}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: process.env.LITELLM_MODEL || "qwen3.8",
      messages: [
        {
          role: "system",
          content: "Reply with JSON {goal, why}. goal is pick, deliver, swap, or explore. Do not name a direction.",
        },
        { role: "user", content: JSON.stringify(snapshot) },
      ],
    }),
  });
  if (!res.ok) return null;
  const body = await res.json();
  return body.choices?.[0]?.message?.content ?? null;
}
