(() => {
  "use strict";
  const value = window.PHASTA_CONFIG?.appStoreUrl?.trim();
  if (!value) return;

  let url;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (url.protocol !== "https:" || url.hostname !== "apps.apple.com") return;

  for (const link of document.querySelectorAll("[data-app-store]")) {
    link.href = url.href;
    link.removeAttribute("aria-disabled");
    link.removeAttribute("aria-describedby");
    link.removeAttribute("tabindex");
    link.removeAttribute("role");
  }
})();
