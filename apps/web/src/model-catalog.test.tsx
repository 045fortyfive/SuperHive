// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetModelCatalog, setModelCatalogLoader, useModelCatalog } from "./model-catalog";

afterEach(() => {
  cleanup();
  resetModelCatalog();
});

function Names({ models }: { models: string[] }) {
  const catalog = useModelCatalog(models);
  return <p>{models.map((model) => catalog.get(model)?.name ?? "-").join(",")}</p>;
}

const payload = {
  models: { "glm-5.3": { id: "zhipuai/glm-5.3", name: "GLM-5.3", vendor: "zhipuai" } },
};

describe("useModelCatalog", () => {
  it("batches lookups from several components into one request and remembers results", async () => {
    const load = vi.fn().mockResolvedValue(payload);
    setModelCatalogLoader(load);
    render(
      <>
        <Names models={["glm-5.3", "opus"]} />
        <Names models={["glm-5.3"]} />
      </>,
    );
    await waitFor(() => expect(screen.getByText("GLM-5.3,-")).toBeTruthy());
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0]![0]).toEqual(expect.arrayContaining(["glm-5.3", "opus"]));
    // 查过的（包括没对上的）不再问
    render(<Names models={["opus", "glm-5.3"]} />);
    await waitFor(() => expect(screen.getByText("-,GLM-5.3")).toBeTruthy());
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("shows nothing without a loader, and ignores failed or malformed answers", async () => {
    render(<Names models={["glm-5.3"]} />);
    expect(screen.getByText("-")).toBeTruthy();
    const load = vi.fn().mockResolvedValue({ models: { "glm-5.3": { name: 1 } } });
    setModelCatalogLoader(load);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    expect(screen.getByText("-")).toBeTruthy();
  });
});
