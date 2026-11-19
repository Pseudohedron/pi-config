---
name: skyrim-modding-workbench
description: Create or modify Skyrim SE/AE mods (ESL/ESP plugins, textures, Papyrus, BSAs, SKSE plugins, NIFs, Outfit Studio conversions, FOMODs) using the user's modding-workbench repo and its PowerShell wrappers. Use when the user asks to make, change, build, test or deploy a Skyrim mod from any directory.
---

# Skyrim Modding Workbench

Mods are built from text sources by PowerShell wrappers in the repo
`C:\Users\Pseudo\source\repos\modding-workbench`.

## Before anything else

1. Read the repo's `AGENTS.md` in full. It holds the hard rules, paths, conventions and
   command reference, and wins over this file.
2. Work with the repo as cwd. Run wrappers as
   `powershell -ExecutionPolicy Bypass -File scripts\<Wrapper>.ps1 <args>`.
3. Restate the task and list the files you expect to touch.

## Wrappers (in `scripts\`)

| Need | Wrapper |
|---|---|
| Bulk records | `Run-Generator -Name`, then `Import-Plugin` |
| One-off record edit | edit YAML in `plugins\<Name>\`, then `Build-Plugin -Name` |
| Validate plugin | `Test-Plugin -Name` |
| Textures | `Convert-Texture -Mod` |
| Papyrus | `Compile-Papyrus -Mod` |
| Third-party files | `Import-Vendor -Mod` (`assets\<Mod>\vendor.psd1`) |
| NIFs | `src\tools\NifTool` |
| BSAs | `Pack-Bsa`, `Unpack-Bsa` |
| SKSE plugin | `New-SksePlugin`, `Build-Skse`, `Test-Skse` |
| Outfit Studio | `Start-OutfitStudio`, `Invoke-OutfitStudio` |
| Assemble | `Build-Mod -Mod [-Package]` |
| Deploy (ask first) | `Deploy-ToTestProfile -Mod` |
| Logs | `Get-GameLogs` |

Arguments and details are in the Commands section of `AGENTS.md`. If a wrapper lacks an
option, extend it (and that table) instead of calling the tool directly.

## Workflow

1. Change the source (YAML, generator, `.psc`, `.cpp`, asset source).
2. Build with the matching wrapper until clean (plugins: also `Test-Plugin`).
3. `Build-Mod`, then ask before deploying.
4. Tell the user what to check in-game; afterwards read the logs.
5. Commit one logical change per commit, if the user wants commits.

Start from an existing mod as a template where one fits, e.g.
`[Pseudo] Riellata Overlays - UBE` (RaceMenu overlays) or `[Pseudo] Misery Hair` (SMP hair).

## Delegation

Do small steps directly. Use subagents only if the user authorises it. For asset review
use `asset-reviewer` (it has a shell), not `reviewer`.
