import { loadEnvFile } from "node:process";
import { parseArgs } from "node:util";
import { createGoModels, MODEL_PROVIDER } from "../src/agent/pi/models.ts";

/** One live call of each kind to every decision model the provider lists: does it answer, how fast, at what cost. */
async function probe(): Promise<void> {
  const models = createGoModels((name) => process.env[name]);
  const question = {
    asked: {
      type: "bool",
      instructions: "Did the owner ask for this action, on this target?",
      criteria: { true: "The owner asked for it.", false: "The owner did not ask for it." },
    },
  } as const;
  const state = (action: string) => ({ owner_messages: ["Please close issue MIPI-197."], action });
  const calls = {
    asked: state("Set the state of issue MIPI-197 to Done"),
    "not-asked": state("Delete the project MiPi"),
    long: state(
      `Comment on issue MIPI-197: ${"All of the checks passed on staging. ".repeat(1400)}`,
    ),
  };
  for (const model of models.getModelsOfType("classifier", MODEL_PROVIDER)) {
    for (const [name, input] of Object.entries(calls)) {
      const started = Date.now();
      const result = await models.classify(
        model,
        { state: input, questions: question },
        { signal: AbortSignal.timeout(30_000), maxRetries: 0 },
      );
      const answer = result.answers.asked;
      console.log(
        [
          model.id,
          name,
          result.stopReason,
          answer?.type === "bool" ? answer.probability.toFixed(4) : "no answer",
          `${Date.now() - started} ms`,
          `${result.usage?.input ?? "?"} tokens`,
          `$${result.usage?.cost.total.toFixed(7) ?? "?"}`,
          (result.errorMessage ?? "").slice(0, 300),
        ].join(" | "),
      );
      if (result.stopReason !== "stop") process.exitCode = 1;
    }
  }
}

const { values } = parseArgs({
  options: { probe: { type: "boolean" }, "env-file": { type: "string" } },
});
if (values["env-file"]) loadEnvFile(values["env-file"]);
if (!process.env.OPENCODE_API_KEY?.trim()) {
  throw new Error("Set OPENCODE_API_KEY or pass --env-file .dev.vars.");
}
await probe();
