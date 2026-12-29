import { useState } from "react";
import "@fontsource-variable/inter";
import "@fontsource-variable/manrope";
import "../src/client/styles.css";
import "../src/client/settings.css";
import "../src/client/phone.css";
import { ApprovalCard } from "../src/client/ApprovalCard.tsx";
import { TranscriptMessage } from "../src/client/Transcript.tsx";
import { Group, InfoRow, Pill, SwitchRow } from "../src/client/settings-ui.tsx";

export default {
  title: "MiPi",
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story: () => React.ReactNode) => (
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
};

export function WelcomeAndSignInConcept() {
  const [step, setStep] = useState(0);
  return (
    <>
      <small>MiPi · Design preview</small>
      <h1>{["Welcome to MiPi", "Welcome back, Alex", "You're signed in"][step]}</h1>
      <Group footnote="Simulation only. No account or passkey required.">
        <InfoRow title="Alex’s MiPi" detail="On this computer" value="Local" />
      </Group>
      <Pill primary onClick={() => setStep((step + 1) % 3)}>
        {["Open MiPi", "Simulate passkey sign-in", "Start again"][step]}
      </Pill>
    </>
  );
}

export function SenderAttribution() {
  const [visible, show] = useState(true);
  return (
    <>
      <Group label="Transcript display">
        <SwitchRow title="Show sender and time" checked={visible} onChange={show} />
      </Group>
      {["Alex", "bot:Garden"].map((speaker, id) => (
        <TranscriptMessage
          key={speaker}
          showStamp={visible}
          entry={{
            id,
            conversationId: 9,
            kind: "message",
            role: "user",
            canFork: false,
            text: id === 0 ? "When should I water the basil?" : "The next watering is on Sunday.",
            stamp: { speaker, time: id === 0 ? "09:41" : "09:42" },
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
