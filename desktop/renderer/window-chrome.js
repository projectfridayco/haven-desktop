(() => {
  const chrome = document.querySelector(".window-chrome");
  const nav = chrome.querySelector(".window-menus");
  if (navigator.platform.startsWith("Mac")) chrome.classList.add("is-mac");
  const menus = {
    File: [["Close window", "close"], ["Quit Studio Haven", "quit"]],
    Edit: [["Undo", "undo"], ["Redo", "redo"], null, ["Cut", "cut"], ["Copy", "copy"], ["Paste", "paste"], ["Select all", "selectAll"]],
    View: [["Reload", "reload"], null, ["Zoom in", "zoomIn"], ["Zoom out", "zoomOut"], ["Actual size", "resetZoom"], ["Toggle full screen", "fullscreen"]],
    Window: [["Minimize", "minimize"], ["Maximize or restore", "maximize"]],
    Help: [["About Studio Haven", "about"]],
  };
  let open = null;
  function close() {
    if (!open) return;
    open.querySelector(".window-menu-list").hidden = true;
    open.firstElementChild.setAttribute("aria-expanded", "false");
    open = null;
  }
  function show(menu) {
    if (open === menu) { close(); return; }
    close(); open = menu;
    menu.querySelector(".window-menu-list").hidden = false;
    menu.firstElementChild.setAttribute("aria-expanded", "true");
  }
  for (const [label, entries] of Object.entries(menus)) {
    const menu = document.createElement("div"); menu.className = "window-menu";
    const trigger = document.createElement("button"); trigger.type = "button"; trigger.textContent = label;
    trigger.setAttribute("aria-expanded", "false");
    trigger.addEventListener("click", () => show(menu));
    const list = document.createElement("div"); list.className = "window-menu-list"; list.hidden = true;
    for (const entry of entries) {
      if (!entry) { list.append(document.createElement("hr")); continue; }
      const button = document.createElement("button"); button.type = "button"; button.textContent = entry[0];
      button.addEventListener("click", () => { close(); void window.havenDesktop.menuAction(entry[1]); });
      list.append(button);
    }
    menu.append(trigger, list); nav.append(menu);
  }
  document.addEventListener("pointerdown", event => { if (!nav.contains(event.target)) close(); });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && open) { const trigger = open.firstElementChild; close(); trigger.focus(); }
    if (event.key === "ArrowDown" && nav.contains(document.activeElement) && open) {
      event.preventDefault(); open.querySelector(".window-menu-list button")?.focus();
    }
  });
  window.addEventListener("blur", close);
})();
