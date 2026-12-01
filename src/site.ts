/**
 * Shared chrome for every page: the stylesheet, the mobile menu and the year.
 *
 * Each page is a real HTML file with its own copy of the header and footer, so
 * this module is the only script most pages need. Pages that render games load
 * one more (home.ts for the lineup, showcase.ts for the full grid).
 */
import "./styles.css";

const header = document.querySelector<HTMLElement>(".site-header");
const toggle = document.querySelector<HTMLButtonElement>(".nav-toggle");
const nav = document.querySelector<HTMLElement>("#nav");

if (header && toggle && nav) {
  const setOpen = (open: boolean): void => {
    header.dataset.open = String(open);
    toggle.setAttribute("aria-expanded", String(open));
  };

  toggle.addEventListener("click", () => {
    setOpen(header.dataset.open !== "true");
  });

  nav.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("a")) setOpen(false);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setOpen(false);
  });
}

const year = document.querySelector<HTMLElement>("[data-year]");
if (year) year.textContent = new Date().getFullYear().toString();
