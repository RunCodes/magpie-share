// Thin launcher: reads providers via bridge, navigates to local service
// The local service sets its own CSP (connect-src 'self' http: https:),
// bypassing magpie's sandbox connect-src 'none'.
(async () => {
  const PORT = 19520;
  let port = PORT;
  let theme = "";
  let lang = "";

  try {
    const themeInfo = await window.magpie?.ready;
    if (themeInfo && typeof themeInfo === "object") {
      if (typeof themeInfo.dark === "boolean") theme = themeInfo.dark ? "dark" : "light";
      if (typeof themeInfo.lang === "string" && themeInfo.lang) lang = themeInfo.lang;
    }
  } catch {}

  try {
    const options = await window.magpie?.options?.get?.();
    const v = Number(options?.port);
    if (Number.isInteger(v) && v > 0 && v <= 65535) port = v;
  } catch {}

  // Read providers and pass via hash
  let providers = "{}";
  try {
    const provs = await window.magpie?.read?.("providers:list");
    if (provs) providers = JSON.stringify(provs);
  } catch {}

  const url = new URL(`http://127.0.0.1:${port}/`);
  if (theme) url.searchParams.set("theme", theme);
  if (lang) url.searchParams.set("lang", lang);
  url.hash = `providers=${encodeURIComponent(providers)}`;

  // Give the local service a moment to finish binding before navigating:
  // a refused navigation replaces this page with the browser's error page,
  // so the navigation is one-shot (magpie's CSP forbids probing first).
  setTimeout(() => location.replace(url.href), 250);
})().catch(() => {
  location.replace(`http://127.0.0.1:${19520}/`);
});