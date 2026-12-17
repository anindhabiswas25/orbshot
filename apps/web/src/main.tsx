// Browser entry. Buffer is the only Node global the Solana libraries need;
// no Node-only service, signer or worker code is bundled.
import "./polyfill.ts";
import "@fontsource-variable/inter";
import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.tsx";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
