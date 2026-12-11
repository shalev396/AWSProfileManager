import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import Privacy from "./Privacy";
import "./index.css";

const rootEl = document.getElementById("root");
if (rootEl === null) {
  throw new Error('Missing root element with id "root"');
}
// /legal/privacy has no file of its own: CloudFront answers unknown paths with index.html (the
// 403/404 rules in aws/cloudformation.yaml), and the page is chosen here. The old addresses
// /privacy and /#privacy lead to it too.
export const PRIVACY_PATH = "/legal/privacy";
const { pathname, hash } = window.location;
if (/^\/privacy(\.html)?\/?$/.test(pathname) || (pathname === "/" && hash === "#privacy")) {
  window.history.replaceState(null, "", PRIVACY_PATH);
}
const isPrivacyPage = /^\/legal\/privacy\/?$/.test(window.location.pathname);
if (isPrivacyPage) {
  document.title = "Privacy Policy - AWS Profile Manager";
}
createRoot(rootEl).render(
  <StrictMode>
    {isPrivacyPage ? <Privacy /> : <App />}
  </StrictMode>,
);
