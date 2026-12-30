// magpie-share sidebar — shows providers, opens browser for login
(async () => {
  await magpie.ready;
  const $ = (s) => document.getElementById(s);

  $("btnLogin").addEventListener("click", () => {
    magpie.open("http://127.0.0.1:19520/login");
  });

  // Show providers
  async function loadProviders() {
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
  }

  function esc(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"); }

  loadProviders();
  // Reload providers when page becomes visible again
  magpie.onVisibility(v => { if (v) loadProviders(); });
})();