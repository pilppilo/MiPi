import React from "react";
import { createRoot } from "react-dom/client";
import { startRegistration, startAuthentication } from "@simplewebauthn/browser";

async function call(path, data) {
  const response = await fetch("/api/auth/" + path, {
    method: data ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!response.ok) throw Error(path + " " + response.status);
  return response.json();
}
async function check() {
  const registration = await startRegistration({
    optionsJSON: await call("passkey/generate-register-options"),
  });
  await call("passkey/verify-registration", { response: registration, name: "Virtual" });
  await call("sign-out", {});
  if (await call("get-session")) throw Error("Session still valid");
  const assertion = await startAuthentication({
    optionsJSON: await call("passkey/generate-authenticate-options"),
  });
  await call("passkey/verify-authentication", { response: assertion });
  if (!(await call("get-session"))?.session) throw Error("Missing passkey session");
  try {
    await call("passkey/verify-authentication", { response: assertion });
  } catch (error) {
    if (/ 4\d\d$/.test(error.message)) return "passed";
    throw error;
  }
  throw Error("Assertion replay succeeded");
}
function Client() {
  const [result, set] = React.useState("ready");
  return (
    <button
      onClick={() =>
        check()
          .then(set)
          .catch((error) => set(error.message))
      }
    >
      {result}
    </button>
  );
}
createRoot(document.body).render(<Client />);
