import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { BoardError } from "../core/types.ts";

export interface PickDirectoryOptions {
  initialDirectory?: string;
  title?: string;
}

export type DirectoryPicker = (
  options?: PickDirectoryOptions,
) => Promise<string | null>;

let activePick: Promise<string | null> | null = null;

/** Opens the host OS native folder picker and returns the chosen path or null if cancelled. */
export async function pickDirectory(
  options: PickDirectoryOptions = {},
): Promise<string | null> {
  if (activePick) return activePick;
  const run = runPlatformPicker(options).finally(() => {
    if (activePick === run) activePick = null;
  });
  activePick = run;
  return run;
}

async function runPlatformPicker(
  options: PickDirectoryOptions,
): Promise<string | null> {
  const title = options.title?.trim() || "选择项目文件夹";
  const initialDir = await resolveInitialDirectory(options.initialDirectory);

  if (process.platform === "win32") {
    return pickOnWindows(title, initialDir);
  }
  if (process.platform === "darwin") {
    return pickOnMacOS(title, initialDir);
  }
  if (process.platform === "linux") {
    return pickOnLinux(title, initialDir);
  }
  throw new BoardError(
    "invalid",
    `Unsupported platform for folder picker: ${process.platform}`,
  );
}

async function resolveInitialDirectory(
  input?: string,
): Promise<string | undefined> {
  const trimmed = input?.trim();
  if (!trimmed) return undefined;
  const candidate = resolve(trimmed);
  if (await isDirectory(candidate)) return candidate;
  const parent = dirname(candidate);
  if (parent !== candidate && (await isDirectory(parent))) return parent;
  return undefined;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export function buildWindowsPickerCSharp(): string {
  return `
using System;
using System.Runtime.InteropServices;

namespace TaskBoardPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  internal class DialogCoclass {}

  [ComImport, Guid("D57C7288-D4AD-4768-BE02-9D969532D960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IFolderPickerDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SlotFileTypes();
    void SlotFileTypeIndex();
    void SlotGetFileTypeIndex();
    void SlotAdvise();
    void SlotUnadvise();
    void SetOptions(uint flags);
    void GetOptions(out uint flags);
    void SetDefaultFolder(IShellFolderItem item);
    void SetFolder(IShellFolderItem item);
    void SlotGetFolder();
    void SlotGetCurrentSelection();
    void SlotSetFileName();
    void SlotGetFileName();
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SlotSetOkButtonLabel();
    void SlotSetFileNameLabel();
    void GetResult(out IShellFolderItem item);
  }

  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IShellFolderItem {
    void SlotBindToHandler();
    void SlotGetParent();
    void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
  }

  public static class NativePicker {
    private const uint FosPickFolders = 0x00000020;
    private const uint FosForceFileSystem = 0x00000040;
    private const uint FosPathMustExist = 0x00000800;
    private const uint SigdnFileSysPath = 0x80058000;
    private const int HrCancelled = unchecked((int)0x800704C7);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(
      string path,
      IntPtr pbc,
      ref Guid riid,
      [MarshalAs(UnmanagedType.Interface)] out IShellFolderItem item
    );

    public static string ChooseFolder(string title, string initialDir) {
      try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch {}
      var dlg = (IFolderPickerDialog)new DialogCoclass();
      uint opts;
      dlg.GetOptions(out opts);
      dlg.SetOptions(opts | FosPickFolders | FosForceFileSystem | FosPathMustExist);
      if (!string.IsNullOrEmpty(title)) dlg.SetTitle(title);
      if (!string.IsNullOrEmpty(initialDir)) {
        Guid iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
        IShellFolderItem initialItem;
        if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref iid, out initialItem) == 0 && initialItem != null) {
          dlg.SetFolder(initialItem);
        }
      }
      int hr = dlg.Show(GetForegroundWindow());
      if (hr == HrCancelled) return null;
      if (hr != 0) Marshal.ThrowExceptionForHR(hr);
      IShellFolderItem chosen;
      dlg.GetResult(out chosen);
      string path;
      chosen.GetDisplayName(SigdnFileSysPath, out path);
      return path;
    }
  }
}`;
}

async function pickOnWindows(
  title: string,
  initialDir?: string,
): Promise<string | null> {
  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$code = @'
${buildWindowsPickerCSharp()}
'@
Add-Type -TypeDefinition $code
$picked = [TaskBoardPicker.NativePicker]::ChooseFolder($env:TASKBOARD_PICKER_TITLE, $env:TASKBOARD_PICKER_DIR)
if ($null -ne $picked -and $picked.Length -gt 0) {
  [Console]::Out.Write($picked)
}
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = await spawnCommand(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded],
    {
      windowsHide: true,
      env: {
        ...process.env,
        TASKBOARD_PICKER_TITLE: title,
        TASKBOARD_PICKER_DIR: initialDir ?? "",
      },
    },
  );
  if (result.code !== 0) {
    throw new BoardError(
      "io",
      result.stderr.trim() || `文件夹选择器退出异常 (${result.code})`,
    );
  }
  const chosen = result.stdout.trim();
  return chosen ? resolve(chosen) : null;
}

async function pickOnMacOS(
  title: string,
  initialDir?: string,
): Promise<string | null> {
  const script = [
    "on run argv",
    "set promptText to item 1 of argv",
    "set startPath to item 2 of argv",
    'if startPath is not "" then',
    "set chosen to choose folder with prompt promptText default location (POSIX file startPath)",
    "else",
    "set chosen to choose folder with prompt promptText",
    "end if",
    "return POSIX path of chosen",
    "end run",
  ].join("\n");

  const result = await spawnCommand("osascript", [
    "-e",
    script,
    "--",
    title,
    initialDir ?? "",
  ]);
  if (result.code !== 0) {
    if (
      result.stderr.includes("-128") ||
      /user canceled/i.test(result.stderr)
    ) {
      return null;
    }
    throw new BoardError(
      "io",
      result.stderr.trim() || `osascript exited with code ${result.code}`,
    );
  }
  const chosen = result.stdout.trim();
  return chosen ? resolve(chosen) : null;
}

async function pickOnLinux(
  title: string,
  initialDir?: string,
): Promise<string | null> {
  const zenityArgs = ["--file-selection", "--directory", "--title", title];
  if (initialDir) {
    zenityArgs.push(
      `--filename=${initialDir.endsWith("/") ? initialDir : `${initialDir}/`}`,
    );
  }
  try {
    const zenity = await spawnCommand("zenity", zenityArgs);
    if (zenity.code === 1) return null;
    if (zenity.code !== 0) {
      throw new BoardError(
        "io",
        zenity.stderr.trim() || `zenity exited with code ${zenity.code}`,
      );
    }
    const chosen = zenity.stdout.trim();
    return chosen ? resolve(chosen) : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
  }

  try {
    const kdialog = await spawnCommand("kdialog", [
      "--getexistingdirectory",
      initialDir ?? homedir(),
      "--title",
      title,
    ]);
    if (kdialog.code === 1) return null;
    if (kdialog.code !== 0) {
      throw new BoardError(
        "io",
        kdialog.stderr.trim() || `kdialog exited with code ${kdialog.code}`,
      );
    }
    const chosen = kdialog.stdout.trim();
    return chosen ? resolve(chosen) : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      throw new BoardError(
        "io",
        "未找到系统文件夹选择工具（zenity / kdialog），请手动输入路径。",
      );
    }
    throw error;
  }
}

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function spawnCommand(
  command: string,
  args: string[],
  options: { windowsHide?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<CommandResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: options.windowsHide,
      env: options.env,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", rejectPromise);
    child.once("close", (code) => {
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}
