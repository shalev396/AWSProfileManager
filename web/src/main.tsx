import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import Privacy from "./Privacy";
import "./index.css";

const rootEl = document.getElementById("root");
if (rootEl === null) {
  throw new Error('Missing root element with id "root"');
}
// /privacy has no file of its own: CloudFront answers unknown paths with index.html (the
// 403/404 rules in aws/cloudformation.yaml), and the page is chosen here.
const isPrivacyPage = /^\/privacy(\.html)?\/?$/.test(window.location.pathname);
if (isPrivacyPage) {
  document.title = "Privacy Policy - AWS Profile Manager";
}
createRoot(rootEl).render(
  <StrictMode>
    {isPrivacyPage ? <Privacy /> : <App />}
  </StrictMode>,
);
