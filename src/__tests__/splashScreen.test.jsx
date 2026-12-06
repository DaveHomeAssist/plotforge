import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import SplashScreen from "../components/SplashScreen.jsx";
import { seedShow } from "../PlotForge.jsx";

function renderSplash(props = {}) {
  const defaults = {
    doc: seedShow(),
    theme: "dark",
    onToggleTheme: vi.fn(),
    onStart: vi.fn(),
    onOpen: vi.fn(() => Promise.resolve({ ok: false, aborted: true })),
    onLoadShow: vi.fn(),
    onImportDoc: vi.fn(),
  };
  const merged = { ...defaults, ...props };
  render(React.createElement(SplashScreen, merged));
  return merged;
}

describe("SplashScreen", () => {
  it("opens the current document in the editor", () => {
    const props = renderSplash();

    fireEvent.click(screen.getByRole("button", { name: /Open editor/i }));

    expect(props.onStart).toHaveBeenCalled();
  });

  it("toggles the app theme from the launch surface", () => {
    const props = renderSplash();

    fireEvent.click(screen.getByRole("button", { name: "Dark" }));

    expect(props.onToggleTheme).toHaveBeenCalled();
  });

  it("shows no prototype account, templates or shared library", () => {
    renderSplash();

    expect(screen.queryByRole("button", { name: /Sign in/i })).toBeNull();
    expect(screen.queryByText("Dave Robertson")).toBeNull();
    expect(screen.queryByRole("button", { name: /Templates/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Shared/i })).toBeNull();
    expect(screen.getAllByRole("button", { name: /Recent/i }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /Archive/i }).length).toBeGreaterThan(0);
  });

  it("switches Library sections from the phone switcher", () => {
    renderSplash();
    const group = screen.getByRole("group", { name: "Library sections" });
    const archive = Array.from(group.querySelectorAll("button")).find(button => /Archive/.test(button.textContent));

    fireEvent.click(archive);

    expect(archive.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("ARCHIVE")).toBeTruthy();
  });
});
