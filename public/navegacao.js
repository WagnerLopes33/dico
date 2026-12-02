document.querySelectorAll("header > .bar").forEach(bar => {
    const menus = [...bar.querySelectorAll(":scope > nav.top[id]")];
    if (!menus.length) return;

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "nav-toggle";
    toggle.setAttribute("aria-expanded", "false");
    toggle.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>Menu`;
    menus[0].before(toggle);

    const close = () => toggle.setAttribute("aria-expanded", "false");
    const syncMenu = () => {
        const active = menus.find(menu => !menu.hidden) ?? menus[0];
        toggle.setAttribute("aria-controls", active.id);
        close();
    };
    syncMenu();
    if (menus.length > 1) {
        const observer = new MutationObserver(syncMenu);
        menus.forEach(menu => observer.observe(menu, { attributes: true, attributeFilter: ["hidden"] }));
    }

    toggle.addEventListener("click", () => {
        toggle.setAttribute("aria-expanded", String(toggle.getAttribute("aria-expanded") !== "true"));
    });
    document.addEventListener("click", event => {
        if (!bar.contains(event.target) || event.target.closest("nav.top a, nav.top button")) close();
    });
    bar.addEventListener("keydown", event => {
        if (event.key !== "Escape" || toggle.getAttribute("aria-expanded") !== "true") return;
        close();
        toggle.focus();
    });
});
