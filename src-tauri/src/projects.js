function renderProjects(model) {
  if (location.protocol !== model.protocol + ":" || location.hostname !== model.host || (location.origin !== model.origin && model.protocol !== "tauri"))
    return;
  let container = document.getElementById("desktop-projects");
  // A window can attach to a compatible server started by an older build.
  if (!container) {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;
    container = document.createElement("section");
    container.id = "desktop-projects";
    container.setAttribute("aria-label", "Projects");
    container.innerHTML =
      '<div class="sidebar-head"><h2>Projects</h2><button class="subtle" type="button" data-project-add>+ Add projects</button></div><nav data-project-list aria-label="Workspace projects"></nav>';
    sidebar.prepend(container);
  }
  const list = container.querySelector("[data-project-list]");
  container.dataset.scope = model.scope || "";
  window.dispatchEvent(new Event("workspace-projects"));
  const add = container.querySelector("[data-project-add]");
  function activate(event, action) {
    if (event.isTrusted) location.assign(model.action + action);
  }
  add.onclick = (event) => activate(event, "add");
  list.replaceChildren(
    ...model.projects.map((project, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.title = project.path;
      const sameName = model.projects.some((other) => other !== project && other.name === project.name);
      button.textContent = sameName ? project.path : project.name;
      if (project.active) button.setAttribute("aria-current", "page");
      button.onclick = (event) => {
        if (!project.active) activate(event, index);
      };
      return button;
    }),
  );
  container.hidden = false;
}
