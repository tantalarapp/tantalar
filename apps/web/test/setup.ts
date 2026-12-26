import { cleanup, configure } from "@testing-library/react";
import { afterEach, vi } from "vitest";
// jsdom has no layout engine; Mantine observes element sizes in browsers.
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
// The first render of a lazy page loads its modules. The default limit of 1 s measures the machine, not the page.
configure({ asyncUtilTimeout: 5_000 });
// Unmount after the last test too. A page that stays mounted can update after jsdom is gone, and that fails the run.
afterEach(cleanup);
