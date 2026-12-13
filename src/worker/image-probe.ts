import { MipiAgent as Base } from "../agent/agent-do.ts";
import { openProbe } from "../agent/pi/image-probe.ts";
export const probePath = "/api/admin/image-probe";
export const probeName: string = "mipi-155-disposable-6b718ab1";
export class MipiAgent extends Base {
  private paused?: Promise<unknown>;
  private experiment?: ReturnType<typeof openProbe>;
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== probePath) return super.fetch(request);
    if (
      this.env.MIPI_ENV !== "staging" ||
      this.env.MIPI_OWNER === probeName ||
      !this.ctx.id.equals(this.env.AGENT.idFromName(probeName))
    )
      return new Response(null, { status: 403 });
    // Only on the disposable id. Close the regular harness and its alarm before replacing its storage.
    this.paused ??= this.exportBegin();
    await this.paused;
    if (request.method === "DELETE") {
      const active = this.experiment;
      this.experiment = undefined;
      if (active) await (await active).close();
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return Response.json({ clean: true });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response(null, { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.experiment ??= openProbe(this.ctx.storage, this.env);
    await (await this.experiment).attach(server);
    return new Response(null, { status: 101, webSocket: client });
  }
}
