// magpie-share sidebar — opens browser for login, shows providers
(async () => {
  await magpie.ready;
  const $ = (s) => document.getElementById(s);

  // Open browser login page (bypasses sandbox CSP)
  $("btnLogin").addEventListener("click", () => {
    magpie.open("http://127.0.0.1:19520/login");
  });

  $("btnLogout").addEventListener("click", () => {
    magpie.open("http://127.0.0.1:19520/logout");
  });

  // Show providers from magpie
  try {
    const provs = await magpie.read("providers:list");
    if (provs && provs.length) {
      const list = $("providerList");
      list.innerHTML = provs.map(p =>
        `<div class="row"><span class="provider-name">${esc(p.name || p.id)}</span></div>`
      ).join("");
      $("providersCard").style.display = "block";
    }
  } catch {}

  function esc(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"); }
})();