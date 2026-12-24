import type { ClientCommand, CommandResult } from "../../protocol.ts";

export type RetriableCommand = Extract<
  ClientCommand,
  {
    readonly type:
      | "bot.create"
      | "chat.create"
      | "conversation.fork"
      | "prompt.submit"
      | "conversation.stop"
      | "worker.stop"
      | "queued.steer";
  }
>;

/** `result` is the agent's answer; absent when the command was given up before one came. */
type Completion = (accepted: boolean, result?: CommandResult) => void;

type PendingCommand = {
  readonly command: RetriableCommand;
  readonly complete?: Completion;
};

/** Retains mutating commands until the server acknowledges their durable request IDs. */
export class CommandOutbox {
  readonly #pending = new Map<string, PendingCommand>();

  enqueue(command: RetriableCommand, complete?: Completion): void {
    if (this.#pending.has(command.requestId)) {
      throw new Error(`Command ${command.requestId} is already pending`);
    }
    this.#pending.set(command.requestId, {
      command,
      ...(complete === undefined ? {} : { complete }),
    });
  }

  has(type: RetriableCommand["type"]): boolean {
    return [...this.#pending.values()].some(({ command }) => command.type === type);
  }

  replay(send: (command: RetriableCommand) => void): void {
    for (const { command } of this.#pending.values()) send(command);
  }

  acknowledge(result: CommandResult): RetriableCommand | undefined {
    const pending = this.#pending.get(result.requestId);
    if (pending === undefined || pending.command.type !== result.command) return undefined;
    this.#pending.delete(result.requestId);
    pending.complete?.(result.ok, result);
    return pending.command;
  }

  cancel(requestId: string): void {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    this.#pending.delete(requestId);
    pending.complete?.(false);
  }

  /** Gives up the waiting commands of these types: the agent now connected doesn't know them. */
  drop(types: ReadonlySet<RetriableCommand["type"]>): void {
    for (const { command } of this.#pending.values()) {
      if (types.has(command.type)) this.cancel(command.requestId);
    }
  }

  clear(): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const command of pending) command.complete?.(false);
  }
}
