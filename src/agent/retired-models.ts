/**
 * Retired models (MIPI-105). Each conversation stores its own model, and Pi Durable fails every run of one whose model
 * is gone ("Model … is not available"). pi-ai drops models between versions (1.8.0 dropped OpenCode Go's
 * `hy4-flash-free`), so after an upgrade MiPi moves every conversation still set to a retired model to the agent's
 * default, keeps its thinking level where the new model allows it, and tells the owner once.
 *
 * Only a model that is gone counts (`isRetiredModel`): a built-in provider's model its catalog no longer has and the
 * owner didn't add. A model that is merely off (provider turned off, no key, not chosen) is the owner's choice and is
 * left alone. The sweep runs when the agent opens and is skipped while the catalog is the one it last checked.
 *
 * Core code: it names no provider.
 */
import type { Context } from "./pi/context.ts";
import { AgentDoc, type ConversationId, type Cursor, type Harness } from "./pi/durable.ts";
import type { Api, Model, Models } from "./pi/models.ts";
import type { ModelRef } from "./pi/shared.ts";
import { AgentSettings, configureModel } from "./settings.ts";
import type { DiagSink } from "./diag.ts";
import type { Delivery } from "./delivery.ts";

export interface RetiredModelSweep {
  readonly harness: Harness;
  /** The agent's models as they are now (provider settings applied). */
  readonly models: Pick<Models, "getModel">;
  /** Whether a model is gone for good (`isRetiredModel` with the owner's custom models). */
  readonly isRetired: (ref: ModelRef) => boolean;
  /** The lane's model, used when the stored default is itself retired. */
  readonly fallback: ModelRef;
  /** The catalog as checked: the sweep is skipped while it is the one stored (`AgentSettings.modelCatalog`). */
  readonly catalog: string;
  readonly delivery: Pick<Delivery, "tellOwner">;
  readonly diag: DiagSink;
  readonly now: number;
  readonly context: Context;
}

export interface RetiredModelReport {
  /** The default model, when it was retired and dropped (back to the lane's model). */
  readonly defaultReplaced?: ModelRef;
  /** The conversations moved, by the model they were on. */
  readonly moved: ReadonlyMap<string, readonly ConversationId[]>;
  /** The model they were moved to. */
  readonly to?: ModelRef;
  /** Why nothing could be moved (the replacement isn't available either); the sweep runs again next open. */
  readonly blocked?: string;
}

const refText = ({ provider, modelId }: ModelRef): string => `${provider}/${modelId}`;
const PAGE = 100;

/** Moves conversations off retired models; returns what changed. */
// pi-ledger L17: Pi Durable fails every run of a conversation whose stored model is gone, so MiPi moves it first.
export async function replaceRetiredModels(sweep: RetiredModelSweep): Promise<RetiredModelReport> {
  const { harness, models, isRetired, fallback, catalog, delivery, diag, now, context } = sweep;
  const checked = await harness.commit(
    async (tx) => (await tx.doc(AgentSettings)).modelCatalog === catalog,
    context,
  );
  if (checked) return { moved: new Map() };

  return harness.commit(async (tx): Promise<RetiredModelReport> => {
    const settings = await tx.doc(AgentSettings);
    let defaultReplaced: ModelRef | undefined;
    if (settings.defaultModel !== undefined && isRetired(settings.defaultModel)) {
      defaultReplaced = { ...settings.defaultModel };
      delete settings.defaultModel;
    }
    // Copied: the stored document can't be read once the commit settles.
    const to: ModelRef = { ...(settings.defaultModel ?? fallback) };
    const target: Model<Api> | undefined = models.getModel(to.provider, to.modelId);

    const stale: { id: ConversationId; from: ModelRef }[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({}, PAGE, cursor);
      for (const record of page.items) {
        const model = (await tx.doc(AgentDoc, record.id)).model;
        if (model !== undefined && isRetired(model))
          stale.push({ id: record.id, from: { ...model } });
      }
      cursor = page.next;
    } while (cursor !== undefined);

    if (target === undefined) {
      // Nothing to move them to: say so, keep the default's change, and look again next open.
      const blocked = `the default model ${refText(to)} isn't available either`;
      if (stale.length > 0 || defaultReplaced !== undefined) {
        diag.emit({
          level: "error",
          source: "models",
          kind: "model.retired_blocked",
          outcome: "fault",
          summary: `Chats on a retired model couldn't be moved: ${blocked}`,
          detail: { conversations: stale.length },
        });
      }
      return {
        ...(defaultReplaced === undefined ? {} : { defaultReplaced }),
        moved: new Map(),
        blocked,
      };
    }

    const moved = new Map<string, ConversationId[]>();
    for (const { id, from } of stale) {
      // The thinking level stays, clamped to what the new model takes; a compaction reserve follows the model.
      await configureModel(tx, id, target);
      const key = refText(from);
      moved.set(key, [...(moved.get(key) ?? []), id]);
    }
    settings.modelCatalog = catalog;

    if (moved.size > 0 || defaultReplaced !== undefined) {
      const gone = [
        ...new Set([...moved.keys(), ...(defaultReplaced ? [refText(defaultReplaced)] : [])]),
      ];
      const count = stale.length;
      for (const from of gone) {
        diag.emit({
          level: "warn",
          source: "models",
          kind: "model.retired",
          outcome: "ok",
          summary: `${from} is no longer available; moved to ${refText(to)}`,
          detail: { from, to: refText(to), conversations: moved.get(from)?.length ?? 0 },
        });
      }
      const chats =
        count === 0
          ? ""
          : ` ${count} chat${count === 1 ? " was" : "s were"} moved to ${target.name}.`;
      const defaultLine =
        defaultReplaced === undefined ? "" : ` The default model is back to ${target.name}.`;
      await delivery.tellOwner(
        tx,
        {
          id: `models-retired:${catalog}`,
          text:
            `${gone.join(", ")} ${gone.length === 1 ? "is" : "are"} no longer available after an update.` +
            chats +
            defaultLine +
            " Pick another model in a chat's Bot settings, or with /model in Telegram.",
        },
        now,
      );
    }
    return { ...(defaultReplaced === undefined ? {} : { defaultReplaced }), moved, to };
  }, context);
}

/** A short, stable fingerprint of the catalog ids (FNV-1a), stored to skip the sweep while nothing changed. */
export function catalogFingerprint(ids: readonly string[]): string {
  let hash = 0x811c9dc5;
  const text = ids.join("\n");
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${ids.length}-${(hash >>> 0).toString(16)}`;
}
