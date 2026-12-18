import { afterEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ OS: "ios" }));
vi.mock("react-native", () => ({ Platform: platform }));

afterEach(() => {
  platform.OS = "ios";
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("native attachment picker", () => {
  it.each(["ios", "android"])("passes a MIME list to the raw %s document module and reads FileSystemFile.size", async (os) => {
    platform.OS = os;
    const read = vi.fn(async () => "YWJj");
    const getDocumentAsync = vi.fn(async () => ({ canceled: false, assets: [{ name: "sample.pdf", uri: "file:///example/sample.pdf" }] }));
    class FileSystemFile {
      size = 3;
      base64 = read;
    }
    vi.stubGlobal("expo", { modules: { ExpoDocumentPicker: { getDocumentAsync }, FileSystem: { FileSystemFile } } });
    const { pickFileHandles } = await import("../client/web");
    const [file] = await pickFileHandles();
    expect(getDocumentAsync).toHaveBeenCalledWith({ type: ["*/*"], copyToCacheDirectory: true, multiple: true });
    expect(file?.size).toBe(3);
    expect(read).not.toHaveBeenCalled();
    expect(await file!.readBase64()).toBe("YWJj");
  });

  it("does not turn a failed permission request into permission to open the album", async () => {
    const launch = vi.fn(async () => ({ canceled: true }));
    vi.stubGlobal("expo", { modules: {
      ExponentImagePicker: { launchImageLibraryAsync: launch, requestMediaLibraryPermissionsAsync: async () => { throw new Error("request failed"); } },
      FileSystem: { FileSystemFile: class {} },
    } });
    const { pickFileHandles } = await import("../client/web");
    await expect(pickFileHandles({ accept: "image/*" })).rejects.toThrow("photo access");
    expect(launch).not.toHaveBeenCalled();
  });

  it("distinguishes a missing document picker from a canceled album selection", async () => {
    vi.stubGlobal("expo", { modules: {
      ExponentImagePicker: { launchImageLibraryAsync: async () => ({ canceled: true, assets: null }) },
      FileSystem: { FileSystemFile: class {} },
    } });
    const { pickFileHandles } = await import("../client/web");
    await expect(pickFileHandles()).rejects.toThrow("file picker");
    expect(await pickFileHandles({ accept: "image/*" })).toEqual([]);
  });

  it("picks files through the app's document picker and reads them as base64", async () => {
    const getDocumentAsync = vi.fn(async () => ({
      canceled: false,
      assets: [{ name: "photo.PNG", uri: "file:///tmp/photo.PNG", mimeType: "image/png", size: 3 }],
    }));
    const base64 = vi.fn(async () => "YWJj");
    class FileSystemFile {
      constructor(readonly uri: string) {}
      info() { return { size: 3 }; }
      base64 = base64;
    }
    vi.stubGlobal("expo", { modules: { ExpoDocumentPicker: { getDocumentAsync }, FileSystem: { FileSystemFile } } });
    const { canAttachFiles, pickFileHandles } = await import("../client/web");
    expect(canAttachFiles()).toBe(true);
    const files = await pickFileHandles({ accept: "image/*", multiple: false });
    expect(getDocumentAsync).toHaveBeenCalledWith({ type: ["image/*"], copyToCacheDirectory: true, multiple: false });
    expect(files).toEqual([{ name: "photo.PNG", mimeType: "image/png", size: 3, readBase64: expect.any(Function) }]);
    expect(await files[0]!.readBase64()).toBe("YWJj");
  });

  it("returns no files without the native picker or after cancellation", async () => {
    const { canAttachFiles, pickFileHandles } = await import("../client/web");
    expect(canAttachFiles()).toBe(false);
    expect(await pickFileHandles()).toEqual([]);
    vi.stubGlobal("expo", {
      modules: {
        ExpoDocumentPicker: { getDocumentAsync: async () => ({ canceled: true, assets: [] }) },
        FileSystem: { FileSystemFile: class { info() { return {}; } async base64() { return ""; } } },
      },
    });
    vi.resetModules();
    const next = await import("../client/web");
    expect(await next.pickFileHandles()).toEqual([]);
  });

  it("opens the photo library for image picks", async () => {
    const launchImageLibraryAsync = vi.fn(async () => ({
      canceled: false,
      assets: [{ uri: "file:///tmp/a.jpg", fileName: "a.jpg", mimeType: "image/jpeg", fileSize: 4 }],
    }));
    const requestMediaLibraryPermissionsAsync = vi.fn(async () => ({ granted: true }));
    class FileSystemFile {
      constructor(readonly uri: string) {}
      info() { return { size: 4 }; }
      async base64() { return "YWJjZA=="; }
    }
    vi.stubGlobal("expo", { modules: { ExponentImagePicker: { launchImageLibraryAsync, requestMediaLibraryPermissionsAsync }, FileSystem: { FileSystemFile } } });
    const { canAttachFiles, pickFileHandles } = await import("../client/web");
    expect(canAttachFiles()).toBe(true);
    const files = await pickFileHandles({ accept: "image/*" });
    expect(launchImageLibraryAsync).toHaveBeenCalledWith({ mediaTypes: ["images"], allowsMultipleSelection: true, quality: 1, preferredAssetRepresentationMode: "compatible" });
    expect(files[0]).toMatchObject({ name: "a.jpg", mimeType: "image/jpeg", size: 4 });
    expect(await files[0]!.readBase64()).toBe("YWJjZA==");
  });

  it("rejects a native file whose size cannot be read", async () => {
    const getDocumentAsync = vi.fn(async () => ({
      canceled: false,
      assets: [{ name: "big.bin", uri: "file:///tmp/big.bin", mimeType: "application/octet-stream" }],
    }));
    class FileSystemFile {
      info() { return {}; }
      async base64() { return ""; }
    }
    vi.stubGlobal("expo", { modules: { ExpoDocumentPicker: { getDocumentAsync }, FileSystem: { FileSystemFile } } });
    vi.resetModules();
    const { pickFileHandles } = await import("../client/web");
    await expect(pickFileHandles()).rejects.toThrow("size");
  });

  it("treats a zero asset size as unknown and falls back to the file info", async () => {
    const getDocumentAsync = vi.fn(async () => ({
      canceled: false,
      assets: [{ name: "photo.png", uri: "file:///tmp/photo.png", mimeType: "image/png", size: 0 }],
    }));
    class FileSystemFile {
      info() { return { size: 1024 }; }
      async base64() { return "YWJj"; }
    }
    vi.stubGlobal("expo", { modules: { ExpoDocumentPicker: { getDocumentAsync }, FileSystem: { FileSystemFile } } });
    vi.resetModules();
    const { pickFileHandles } = await import("../client/web");
    const files = await pickFileHandles();
    expect(files[0]?.size).toBe(1024);
  });

  it("surfaces a denied photo permission", async () => {
    vi.stubGlobal("expo", {
      modules: {
        ExponentImagePicker: { launchImageLibraryAsync: vi.fn(), requestMediaLibraryPermissionsAsync: vi.fn(async () => ({ granted: false })) },
        FileSystem: { FileSystemFile: class { info() { return { size: 1 }; } async base64() { return ""; } } },
      },
    });
    vi.resetModules();
    const { pickFileHandles } = await import("../client/web");
    await expect(pickFileHandles({ accept: "image/*" })).rejects.toThrow("photo access");
  });
});
