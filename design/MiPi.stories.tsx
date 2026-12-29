import type { Meta } from "@storybook/react-vite";
import { useState } from "react";
import "@fontsource-variable/inter";
import "@fontsource-variable/manrope";
import "../src/client/styles.css";
import "../src/client/settings.css";
import "../src/client/phone.css";
import { MiPiMark } from "../src/client/marks.tsx";
import "./welcome.css";
import { ApprovalCard } from "../src/client/ApprovalCard.tsx";
import { TranscriptMessage } from "../src/client/Transcript.tsx";
import { Group, InfoRow, Pill, SwitchRow } from "../src/client/settings-ui.tsx";

export default {
  title: "MiPi",
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story, context) =>
      context.parameters.welcome ? (
        <Story />
      ) : (
        <main
          style={{
            background: "var(--bg)",
            color: "var(--ink)",
            minHeight: "100vh",
            padding: "clamp(16px, 6vw, 64px)",
          }}
        >
          <div style={{ maxWidth: 560, margin: "0 auto" }}>
            <Story />
          </div>
        </main>
      ),
  ],
} satisfies Meta;

const routes = [
  {
    title: "On this computer",
    description: "Runs while this computer is awake.",
    path: "M3 4h18v13H3z M8 21h8 M12 17v4",
    heading: "Set up on this computer",
    detail:
      "MiPi will keep your chats here. Your AI provider still receives the messages it needs to answer.",
  },
  {
    title: "In the cloud",
    description: "Stays online when you close your laptop.",
    path: "M6 19a5 5 0 0 1-1-9.9A7 7 0 0 1 18.6 9 5 5 0 0 1 18 19Z",
    heading: "Set up on Cloudflare",
    detail:
      "You’ll need a Cloudflare account. Your agent and chat history will live in your account.",
  },
  {
    title: "Connect to an existing MiPi",
    heading: "Welcome back, Alex",
    detail: "Sign in to Alex’s MiPi at home.example.",
  },
];

export function WelcomeAndSignInConcept() {
  const [choice, choose] = useState<number>();
  const [done, finish] = useState(false);
  const route = choice === undefined ? undefined : routes[choice];
  return (
    <main className="welcome">
      <section>
        <div className="hello">
          <MiPiMark />
        </div>
        <h1 aria-live="polite">{done ? "You’re all set" : (route?.heading ?? "Hi, I’m MiPi.")}</h1>
        <p>
          {done
            ? "That’s the end of this preview. Nothing was installed or connected."
            : (route?.detail ?? "I’m your personal AI assistant. Where would you like me to run?")}
        </p>
        {route === undefined ? (
          routes.map(({ title, description, path }, i) => (
            <button
              type="button"
              key={title}
              className={path ? "place" : "quiet"}
              onClick={() => choose(i)}
            >
              {path && (
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d={path} />
                </svg>
              )}
              <span>
                {title}
                {description && <small>{description}</small>}
              </span>
              <span aria-hidden="true">→</span>
            </button>
          ))
        ) : (
          <>
            {!done && (
              <button type="button" className="next" onClick={() => finish(true)}>
                {choice === 2 ? "Try passkey sign-in" : "Preview setup"}
              </button>
            )}
            <button
              type="button"
              className="quiet"
              onClick={() => {
                choose(undefined);
                finish(false);
              }}
            >
              {done ? "Try another path" : "← Back"}
            </button>
          </>
        )}
      </section>
      <footer>Interactive preview · No changes will be made</footer>
    </main>
  );
}
WelcomeAndSignInConcept.parameters = { welcome: true };

export function SenderAttribution() {
  const [visible, show] = useState(true);
  return (
    <>
      <Group label="Transcript display">
        <SwitchRow title="Show sender and time" checked={visible} onChange={show} />
      </Group>
      {["Alex", "bot:Garden"].map((speaker, index) => (
        <TranscriptMessage
          key={speaker}
          showStamp={visible}
          entry={{
            id: index + 1,
            conversationId: 9,
            kind: "message",
            role: "user",
            canFork: false,
            text:
              index === 0 ? "When should I water the basil?" : "The next watering is on Sunday.",
            stamp: { speaker, time: index === 0 ? "09:41" : "09:42" },
          }}
        />
      ))}
    </>
  );
}

export function Approval() {
  const [result, setResult] = useState("");
  if (result)
    return (
      <>
        <p role="status">Preview decision · {result}</p>
        <Pill onClick={() => setResult("")}>Try again</Pill>
      </>
    );
  return (
    <ApprovalCard
      disabled={false}
      botLabel={() => "Garden"}
      approval={{
        id: "1",
        conversationId: 9,
        tool: "remember",
        summary: "Water the basil on Sundays",
        reason: "This turn read a web page.",
        arguments: JSON.stringify({ text: "Water the basil on Sundays" }),
      }}
      onDecide={async (decision) => {
        setResult(String(decision));
        return { ok: true };
      }}
    />
  );
}

export function Settings() {
  const [enabled, set] = useState(false);
  return (
    <Group caption="Notifications" footnote="Preview only. This won't change your device settings.">
      <InfoRow title="Installation" value="Alex’s MiPi" />
      <SwitchRow title="Notify me when a reply is ready" checked={enabled} onChange={set} />
      {enabled && <InfoRow title="Delivery" value="This device" />}
    </Group>
  );
}
