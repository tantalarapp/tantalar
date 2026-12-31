import React from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Button, MantineProvider, Menu } from "@mantine/core";

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

function DemoMenu() {
  return (
    <MantineProvider env="test">
      <Menu withinPortal>
        <Menu.Target>
          <Button>Open menu</Button>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Item>Run action</Menu.Item>
        </Menu.Dropdown>
      </Menu>
    </MantineProvider>
  );
}

describe("Mantine transition teardown", () => {
  let leakedCallbackRan = false;

  it("cancels pending rAF and transition timers scheduled during a test on teardown", async () => {
    render(<DemoMenu />);
    fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Run action" }));
    // Schedule an explicit animation frame + nested timer matching Mantine useTransition.
    requestAnimationFrame(() => {
      window.setTimeout(() => {
        leakedCallbackRan = true;
      }, 10);
    });
    window.setTimeout(() => {
      leakedCallbackRan = true;
    }, 10);
  });

  it("did not allow timers from the previous test to fire after teardown", async () => {
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(leakedCallbackRan).toBe(false);
  });
});
