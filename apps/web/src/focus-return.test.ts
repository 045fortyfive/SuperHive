// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { returnFocus } from "./focus-return";

describe("returnFocus", () => {
  it("keeps pointer focus quiet across modifier keys until keyboard navigation starts", () => {
    window.dispatchEvent(new Event("pointerdown"));
    for (const key of ["Shift", "Control", "Alt", "Meta", "AltGraph"]) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key }));
      expect(document.body.hasAttribute("data-pointer-focus")).toBe(true);
    }
    for (const key of ["Tab", "ArrowRight", "Escape"]) {
      window.dispatchEvent(new Event("pointerdown"));
      window.dispatchEvent(new KeyboardEvent("keydown", { key }));
      expect(document.body.hasAttribute("data-pointer-focus")).toBe(false);
    }
  });

  it("hides the focus ring after a pointer close and keeps it after a keyboard close", () => {
    const button = document.createElement("button");
    document.body.append(button);
    const focus = vi.spyOn(button, "focus");

    window.dispatchEvent(new Event("pointerdown"));
    returnFocus(button);
    expect(focus).toHaveBeenLastCalledWith({ focusVisible: false });

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    returnFocus(button);
    expect(focus).toHaveBeenLastCalledWith({ focusVisible: true });

    expect(() => returnFocus(null)).not.toThrow();
    button.remove();
  });
});
