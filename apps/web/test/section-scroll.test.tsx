import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSectionScroll } from "../src/shell/section-scroll";

const IDS = ["first", "second", "third"] as const;
type Id = (typeof IDS)[number];
/** The page: each section starts here, the window shows 1000px, and the page ends at `height`. */
const page = { tops: { first: 400, second: 1400, third: 2400 } as Record<Id, number>, height: 5000, y: 0 };

function Sections({ active = true }: { active?: boolean }) {
  const [current, setCurrent] = useState<Id>("first");
  const aim = useSectionScroll({ ids: IDS, prefix: "part-", active, onSection: setCurrent });
  return <>
    <output>{current}</output>
    {IDS.map(id => <section key={id} id={`part-${id}`} style={{ scrollMarginTop: "100px" }}>
      <h2>{id}</h2><button type="button" onClick={() => { setCurrent(id); aim(id); }}>Open {id}</button>
    </section>)}
  </>;
}
const scrollTo = (y: number) => { page.y = y; fireEvent.scroll(window); act(() => { vi.advanceTimersByTime(20); }); };
const rest = () => act(() => { vi.advanceTimersByTime(500); });
const marked = () => screen.getByRole("status").textContent;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(page, { tops: { first: 400, second: 1400, third: 2400 }, height: 5000, y: 0 });
  vi.stubGlobal("innerHeight", 1000);
  vi.spyOn(window, "scrollY", "get").mockImplementation(() => page.y);
  vi.spyOn(document.documentElement, "scrollHeight", "get").mockImplementation(() => page.height);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const id = this.closest("section")?.id.slice(5) as Id | undefined;
    const top = id ? page.tops[id] - page.y : 0;
    return { top, bottom: top + 30 } as DOMRect;
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("marks the first heading near the top, or else the section that fills the top", () => {
  render(<Sections />);
  scrollTo(700); expect(marked()).toBe("first");
  scrollTo(1000); expect(marked()).toBe("second");
  scrollTo(1800); expect(marked()).toBe("second");
  scrollTo(2200); expect(marked()).toBe("third");
  scrollTo(300); expect(marked()).toBe("first");
});

it("keeps an opened section while the page moves, and follows the next scroll by hand", () => {
  render(<Sections />);
  fireEvent.click(screen.getByRole("button", { name: "Open third" }));
  scrollTo(900); expect(marked()).toBe("third");
  scrollTo(2300); rest(); expect(marked()).toBe("third");
  scrollTo(300); expect(marked()).toBe("first");
});

it("follows the person who stops the move on its way", () => {
  render(<Sections />);
  fireEvent.click(screen.getByRole("button", { name: "Open third" }));
  scrollTo(1300); expect(marked()).toBe("third");
  rest(); expect(marked()).toBe("second");
  fireEvent.click(screen.getByRole("button", { name: "Open third" }));
  fireEvent.touchMove(window);
  scrollTo(300); expect(marked()).toBe("first");
});

it("marks the last section at the end of the page, but keeps one that a link opened there", () => {
  page.height = 2200;
  page.tops = { first: 400, second: 1700, third: 2000 };
  render(<Sections />);
  scrollTo(1200); expect(marked()).toBe("third");
  fireEvent.click(screen.getByRole("button", { name: "Open second" }));
  scrollTo(1200); rest(); expect(marked()).toBe("second");
  scrollTo(300); expect(marked()).toBe("first");
});

it("does nothing while the sections are not shown", () => {
  render(<Sections active={false} />);
  scrollTo(2300); rest(); expect(marked()).toBe("first");
});

it("follows a keyboard scroll that interrupts a jump", () => {
  render(<Sections />);
  fireEvent.click(screen.getByRole("button", { name: "Open third" }));
  fireEvent.keyDown(window, { key: "PageUp" });
  scrollTo(1300);
  expect(marked()).toBe("second");
});
