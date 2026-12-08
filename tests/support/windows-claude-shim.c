/*
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Windows companion tests need a real claude.exe. Node spawn does not run a
 * shebang script or a .cmd file unless shell is set, and the Claude spawn
 * sites do not set it. This exe reads node-path.txt beside itself and runs
 * claude-stub.mjs with that node, inheriting the stdio pipes.
 *
 * Rebuild: zig cc -target x86_64-windows-gnu -municode -Os -o tests/support/windows-claude-shim.exe tests/support/windows-claude-shim.c
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wchar.h>
#include <stdlib.h>

static int append_char(wchar_t *out, size_t cap, size_t *len, wchar_t ch) {
  if (*len + 1 >= cap) return 0;
  out[(*len)++] = ch;
  return 1;
}

static int append_arg(wchar_t *out, size_t cap, size_t *len, const wchar_t *arg) {
  size_t i;
  if (*len > 0 && !append_char(out, cap, len, L' ')) return 0;
  if (!append_char(out, cap, len, L'"')) return 0;
  for (i = 0;; i++) {
    size_t slashes = 0;
    while (arg[i] == L'\\') {
      slashes++;
      i++;
    }
    if (arg[i] == L'\0') {
      size_t n;
      for (n = 0; n < slashes * 2; n++) {
        if (!append_char(out, cap, len, L'\\')) return 0;
      }
      break;
    }
    if (arg[i] == L'"') {
      size_t n;
      for (n = 0; n < slashes * 2 + 1; n++) {
        if (!append_char(out, cap, len, L'\\')) return 0;
      }
      if (!append_char(out, cap, len, L'"')) return 0;
    } else {
      size_t n;
      for (n = 0; n < slashes; n++) {
        if (!append_char(out, cap, len, L'\\')) return 0;
      }
      if (!append_char(out, cap, len, arg[i])) return 0;
    }
  }
  return append_char(out, cap, len, L'"');
}

static void fail(const wchar_t *message) {
  DWORD written = 0;
  HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
  char buf[256];
  int n = WideCharToMultiByte(CP_UTF8, 0, message, -1, buf, sizeof buf, NULL, NULL);
  if (n > 1 && err != NULL && err != INVALID_HANDLE_VALUE) {
    WriteFile(err, buf, (DWORD)(n - 1), &written, NULL);
    WriteFile(err, "\n", 1, &written, NULL);
  }
}

static int read_utf8_file(const wchar_t *path, wchar_t *out, size_t cap) {
  HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  char bytes[1024];
  DWORD n = 0;
  int wide;
  if (file == INVALID_HANDLE_VALUE) return 0;
  if (!ReadFile(file, bytes, sizeof bytes - 1, &n, NULL)) {
    CloseHandle(file);
    return 0;
  }
  CloseHandle(file);
  while (n > 0 && (bytes[n - 1] == '\n' || bytes[n - 1] == '\r' || bytes[n - 1] == ' ')) n--;
  bytes[n] = '\0';
  wide = MultiByteToWideChar(CP_UTF8, 0, bytes, -1, out, (int)cap);
  return wide > 1;
}

int wmain(int argc, wchar_t **argv) {
  wchar_t module[MAX_PATH];
  wchar_t dir[MAX_PATH];
  wchar_t node_path_file[MAX_PATH];
  wchar_t stub[MAX_PATH];
  wchar_t node[1024];
  wchar_t cmdline[32768];
  size_t len = 0;
  DWORD module_len;
  wchar_t *slash;
  STARTUPINFOW si;
  PROCESS_INFORMATION pi;
  DWORD wait_result;
  DWORD exit_code = 1;
  int i;

  module_len = GetModuleFileNameW(NULL, module, MAX_PATH);
  if (module_len == 0 || module_len >= MAX_PATH) {
    fail(L"claude shim: module path");
    return 1;
  }
  slash = wcsrchr(module, L'\\');
  if (slash == NULL) slash = wcsrchr(module, L'/');
  if (slash == NULL || (size_t)(slash - module) >= MAX_PATH) {
    fail(L"claude shim: module directory");
    return 1;
  }
  wcsncpy(dir, module, (size_t)(slash - module));
  dir[slash - module] = L'\0';
  if (swprintf(node_path_file, MAX_PATH, L"%ls\\node-path.txt", dir) < 0 ||
      swprintf(stub, MAX_PATH, L"%ls\\claude-stub.mjs", dir) < 0) {
    fail(L"claude shim: sibling path");
    return 1;
  }
  if (!read_utf8_file(node_path_file, node, 1024)) {
    fail(L"claude shim: node-path.txt");
    return 1;
  }
  if (!append_arg(cmdline, 32768, &len, node) || !append_arg(cmdline, 32768, &len, stub)) {
    fail(L"claude shim: command line");
    return 1;
  }
  for (i = 1; i < argc; i++) {
    if (!append_arg(cmdline, 32768, &len, argv[i])) {
      fail(L"claude shim: command line");
      return 1;
    }
  }
  cmdline[len] = L'\0';

  ZeroMemory(&si, sizeof si);
  si.cb = sizeof si;
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  ZeroMemory(&pi, sizeof pi);
  if (!CreateProcessW(node, cmdline, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi)) {
    fail(L"claude shim: CreateProcess");
    return 1;
  }
  CloseHandle(pi.hThread);
  wait_result = WaitForSingleObject(pi.hProcess, INFINITE);
  if (wait_result == WAIT_OBJECT_0) GetExitCodeProcess(pi.hProcess, &exit_code);
  CloseHandle(pi.hProcess);
  return wait_result == WAIT_OBJECT_0 ? (int)exit_code : 1;
}
