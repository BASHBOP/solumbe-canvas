(() => {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const choices = ["system", "light", "dark"];
  const read = () => {
    try {
      return window.localStorage.getItem("canvas:appearance");
    } catch {
      return null;
    }
  };
  let preference = read();
  const apply = () => {
    if (!choices.includes(preference)) preference = "system";
    document.documentElement.dataset.appearance = preference;
    document.documentElement.dataset.theme = preference === "system" ? (media.matches ? "dark" : "light") : preference;
  };
  apply();
  media.addEventListener("change", apply);
  window.addEventListener("storage", () => {
    preference = read();
    apply();
  });
  window.addEventListener("canvas:appearance", (event) => {
    preference = event.detail;
    apply();
  });
})();
