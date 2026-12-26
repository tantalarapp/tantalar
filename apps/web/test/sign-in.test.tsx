import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";

const loginMock = vi.hoisted(() => vi.fn());

vi.mock("../src/api", () => ({
  api: {
    login: loginMock,
  },
}));

import { SignInPage } from "../src/pages/SignInPage";

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

beforeEach(() => {
  loginMock.mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => cleanup());

describe("SignInPage", () => {
  it("keeps Remember me unchecked by default and passes false on submit", async () => {
    const onSignedIn = vi.fn();
    render(
      <MantineProvider env="test">
        <SignInPage onSignedIn={onSignedIn} />
      </MantineProvider>,
    );

    const remember = screen.getByRole("checkbox", { name: "Remember me" }) as HTMLInputElement;
    expect(remember.checked).toBe(false);

    fireEvent.change(screen.getByLabelText(/Username/), { target: { value: "robin" } });
    fireEvent.change(screen.getByLabelText(/Password/), { target: { value: "secret-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(loginMock).toHaveBeenCalledWith("robin", "secret-pass", false));
    expect(onSignedIn).toHaveBeenCalledTimes(1);
  });

  it("passes rememberMe=true when checked and surfaces sign-in errors", async () => {
    const onSignedIn = vi.fn();
    loginMock.mockRejectedValueOnce(new Error("Invalid credentials")).mockResolvedValueOnce({ ok: true });
    render(
      <MantineProvider env="test">
        <SignInPage onSignedIn={onSignedIn} />
      </MantineProvider>,
    );

    fireEvent.change(screen.getByLabelText(/Username/), { target: { value: "robin" } });
    fireEvent.change(screen.getByLabelText(/Password/), { target: { value: "wrong-pass" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Remember me" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(loginMock).toHaveBeenCalledWith("robin", "wrong-pass", true));
    expect((await screen.findByRole("alert")).textContent).toBe("Invalid credentials");
    expect(onSignedIn).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Password/), { target: { value: "right-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(loginMock).toHaveBeenCalledWith("robin", "right-pass", true));
    expect(onSignedIn).toHaveBeenCalledTimes(1);
  });
});
