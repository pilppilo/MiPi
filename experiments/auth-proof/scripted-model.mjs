// A model for the latency comparison and the Cloudflare validation: one request, one fixed answer. No provider.
/** The scripted model: one request, one short answer that names the turn. */
export async function model(request) {
  const url = new URL(request.url);
  if (url.hostname !== "opencode.ai" || !url.pathname.endsWith("/chat/completions"))
    return new Response(null, { status: 503 });
  const body = await request.json();
  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({
      id: "lab",
      object: "chat.completion.chunk",
      created: 1,
      model: body.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish === null
        ? {}
        : { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }),
    })}\n\n`;
  return new Response(
    chunk({ role: "assistant", content: "" }) +
      chunk({ content: "A short answer." }) +
      chunk({}, "stop") +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}
