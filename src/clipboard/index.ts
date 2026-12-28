/**
 * Cross-platform clipboard access.
 *
 * The OS clipboard can hold text or a list of file references (paths/URIs).
 * Each platform exposes this differently:
 *   - Windows: PowerShell Clipboard with FileDropList format
 *   - Linux:   xclip / xsel with text/uri-list
 *   - macOS:   pbpaste / pbcopy with file:// URLs
 *
 * We shell out to the platform's native tooling so no native npm modules
 * are required. Detection is best-effort: if a platform tool is missing,
 * the corresponding operation returns null/[] and the caller falls back.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { platform } from "node:os";

const execFileAsync = promisify(execFile);

export type ClipboardContent =
  | { kind: "text"; text: string }
  | { kind: "files"; paths: string[] }
  | { kind: "empty" };

const OS = platform();

/** Detects whether the current OS is one we have a clipboard backend for. */
export function clipboardSupported(): boolean {
  return OS === "win32" || OS === "linux" || OS === "darwin";
}

/** Reads the current clipboard content (text or file list). */
export async function readClipboard(): Promise<ClipboardContent> {
  try {
    const files = await readFileList();
    if (files && files.length > 0) return { kind: "files", paths: files };
  } catch {
    // fall through to text
  }
  try {
    const text = await readText();
    if (text && text.length > 0) return { kind: "text", text };
  } catch {
    // ignore
  }
  return { kind: "empty" };
}

/** Reads plain text from the clipboard. */
export async function readText(): Promise<string> {
  if (OS === "win32") {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-Command", "Get-Clipboard -Raw"],
      { timeout: 8000, maxBuffer: 10 * 1024 * 1024 }
    );
    return stdout.replace(/\r\n/g, "\n").replace(/\n$/, "");
  }
  if (OS === "linux") {
    // Prefer xclip, fall back to xsel.
    try {
      const { stdout } = await execFileAsync("xclip", ["-selection", "clipboard", "-o"], {
        timeout: 5000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return stdout;
    } catch {
      const { stdout } = await execFileAsync("xsel", ["--clipboard", "--output"], {
        timeout: 5000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return stdout;
    }
  }
  if (OS === "darwin") {
    const { stdout } = await execFileAsync("pbpaste", [], {
      timeout: 5000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  }
  throw new Error(`Unsupported platform: ${OS}`);
}

/** Writes plain text to the clipboard. */
export async function writeText(text: string): Promise<void> {
  if (OS === "win32") {
    // Use -NoProfile and pass via stdin to avoid quoting issues.
    await new Promise<void>((resolve, reject) => {
      const ps = execFile(
        "powershell.exe",
        ["-NoProfile", "-Command", "$input | Set-Clipboard"],
        { timeout: 8000 },
        (err) => (err ? reject(err) : resolve())
      );
      ps.stdin?.write(text, "utf8");
      ps.stdin?.end();
    });
    return;
  }
  if (OS === "linux") {
    try {
      await new Promise<void>((resolve, reject) => {
        const x = execFile(
          "xclip",
          ["-selection", "clipboard", "-i"],
          { timeout: 5000 },
          (err) => (err ? reject(err) : resolve())
        );
        x.stdin?.write(text, "utf8");
        x.stdin?.end();
      });
      return;
    } catch {
      // fall back to xsel
      await new Promise<void>((resolve, reject) => {
        const x = execFile(
          "xsel",
          ["--clipboard", "--input"],
          { timeout: 5000 },
          (err) => (err ? reject(err) : resolve())
        );
        x.stdin?.write(text, "utf8");
        x.stdin?.end();
      });
      return;
    }
  }
  if (OS === "darwin") {
    await new Promise<void>((resolve, reject) => {
      const p = execFile("pbcopy", [], { timeout: 5000 }, (err) =>
        err ? reject(err) : resolve()
      );
      p.stdin?.write(text, "utf8");
      p.stdin?.end();
    });
    return;
  }
  throw new Error(`Unsupported platform: ${OS}`);
}

/**
 * Reads a list of file paths from the clipboard, or null if the clipboard
 * does not currently hold file references.
 */
export async function readFileList(): Promise<string[] | null> {
  if (OS === "win32") return readFileListWindows();
  if (OS === "linux") return readFileListLinux();
  if (OS === "darwin") return readFileListMacOS();
  return null;
}

/** Writes a list of file paths to the clipboard as a file-drop list. */
export async function writeFileList(paths: string[]): Promise<void> {
  if (OS === "win32") return writeFileListWindows(paths);
  if (OS === "linux") return writeFileListLinux(paths);
  if (OS === "darwin") return writeFileListMacOS(paths);
  throw new Error(`Unsupported platform: ${OS}`);
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

async function readFileListWindows(): Promise<string[] | null> {
  // Use .NET Windows Forms Clipboard via PowerShell to get FileDropList.
  const ps = [
    "Add-Type -AssemblyName System.Windows.Forms;",
    "$d=[System.Windows.Forms.Clipboard]::GetFileDropList();",
    "if ($d -and $d.Count -gt 0) { $d | ForEach-Object { Write-Output $_ } }",
  ].join(" ");
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-STA", "-Command", ps],
      { timeout: 8000, maxBuffer: 10 * 1024 * 1024 }
    );
    const lines = stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return lines.length > 0 ? lines : null;
  } catch {
    return null;
  }
}

async function writeFileListWindows(paths: string[]): Promise<void> {
  // Pass paths via a temp file to avoid PowerShell command-line escaping issues
  // (backslashes in Windows paths get mangled when inlined into -Command).
  const { writeFile, unlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const tmp = join(tmpdir(), `deskdrop-clips-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  await writeFile(tmp, paths.join("\n"), "utf8");
  try {
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      `$lines = Get-Content -LiteralPath '${tmp.replace(/'/g, "''")}' | Where-Object { $_ -ne '' };`,
      "$d = New-Object System.Collections.Specialized.StringCollection;",
      "foreach ($p in $lines) { [void]$d.Add($p) };",
      "[System.Windows.Forms.Clipboard]::SetFileDropList($d);",
    ].join(" ");
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-STA", "-Command", ps],
      { timeout: 10000 }
    );
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Linux
// ---------------------------------------------------------------------------

async function readFileListLinux(): Promise<string[] | null> {
  // Try xclip with text/uri-list target first.
  try {
    const { stdout } = await execFileAsync(
      "xclip",
      ["-selection", "clipboard", "-t", "text/uri-list", "-o"],
      { timeout: 5000, maxBuffer: 10 * 1024 * 1024 }
    );
    const uris = parseUriList(stdout);
    if (uris.length > 0) return uris;
  } catch {
    // ignore
  }
  // Try xsel.
  try {
    const { stdout } = await execFileAsync(
      "xsel",
      ["--clipboard", "--output"],
      { timeout: 5000, maxBuffer: 10 * 1024 * 1024 }
    );
    const uris = parseUriList(stdout);
    if (uris.length > 0) return uris;
  } catch {
    // ignore
  }
  return null;
}

async function writeFileListLinux(paths: string[]): Promise<void> {
  const uris = paths.map((p) => `file://${p}`).join("\n");
  try {
    await new Promise<void>((resolve, reject) => {
      const x = execFile(
        "xclip",
        ["-selection", "clipboard", "-t", "text/uri-list", "-i"],
        { timeout: 5000 },
        (err) => (err ? reject(err) : resolve())
      );
      x.stdin?.write(uris, "utf8");
      x.stdin?.end();
    });
    return;
  } catch {
    // fall back to xsel
    await new Promise<void>((resolve, reject) => {
      const x = execFile(
        "xsel",
        ["--clipboard", "--input"],
        { timeout: 5000 },
        (err) => (err ? reject(err) : resolve())
      );
      x.stdin?.write(uris, "utf8");
      x.stdin?.end();
    });
  }
}

// ---------------------------------------------------------------------------
// macOS
// ---------------------------------------------------------------------------

async function readFileListMacOS(): Promise<string[] | null> {
  // NSPasteboard file URLs via osascript.
  const script = [
    'set theFiles to (the clipboard as «class furl»)',
    "set out to \"\"",
    "repeat with f in theFiles",
    "  set out to out & (POSIX path of f) & linefeed",
    "end repeat",
    "return out",
  ].join("\n");
  try {
    const { stdout } = await execFileAsync("osascript", ["-e", script], {
      timeout: 8000,
      maxBuffer: 10 * 1024 * 1024,
    });
    const lines = stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return lines.length > 0 ? lines : null;
  } catch {
    return null;
  }
}

async function writeFileListMacOS(paths: string[]): Promise<void> {
  // Set clipboard to file URLs.
  const fileUrls = paths.map((p) => `file://${p}`).join("\n");
  await new Promise<void>((resolve, reject) => {
    const p = execFile("pbcopy", [], { timeout: 5000 }, (err) =>
      err ? reject(err) : resolve()
    );
    p.stdin?.write(fileUrls, "utf8");
    p.stdin?.end();
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Parses a text/uri-list payload into local file paths. */
function parseUriList(input: string): string[] {
  const paths: string[] = [];
  for (const raw of input.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("file://")) {
      try {
        const url = new URL(line);
        paths.push(decodeURIComponent(url.pathname));
      } catch {
        // ignore malformed
      }
    } else if (line.startsWith("/")) {
      paths.push(line);
    }
  }
  return paths;
}

/** Synchronous variant for simple text reads (used by tests / hot paths). */
export function readTextSync(): string {
  if (OS === "win32") {
    return execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "Get-Clipboard -Raw"],
      { timeout: 8000, maxBuffer: 10 * 1024 * 1024 }
    )
      .toString()
      .replace(/\r\n/g, "\n")
      .replace(/\n$/, "");
  }
  if (OS === "linux") {
    try {
      return execFileSync("xclip", ["-selection", "clipboard", "-o"], {
        timeout: 5000,
        maxBuffer: 10 * 1024 * 1024,
      }).toString();
    } catch {
      return execFileSync("xsel", ["--clipboard", "--output"], {
        timeout: 5000,
        maxBuffer: 10 * 1024 * 1024,
      }).toString();
    }
  }
  if (OS === "darwin") {
    return execFileSync("pbpaste", [], {
      timeout: 5000,
      maxBuffer: 10 * 1024 * 1024,
    }).toString();
  }
  return "";
}
