---
schemaVersion: 1
slug: kitchen-inventory
title: The Kitchen
tagline: "A local-first pantry, fridge and freezer inventory with optional photo scanning."
why: I wanted to know what food is in the house without keeping that list in a hosted service. The inventory lives on my own computer, and photo scanning of shelves is there when typing everything in would be too much.
kind: app
tags: ["local-first", "web", "javascript", "ai-vision"]
launched: 2026-12-15
links:
  repo: https://github.com/seanperkins/kitchen-inventory
palette:
  source: "styles.css (cream and deep green; muted darkened from #7a8075 for 4.5:1)"
  light: { ground: "#f8f7f2", surface: "#fffefa", ink: "#293b30", muted: "#646a60", rule: "#e5e6dc", accent: "#314b3d" }
facts:
  platform: ["web"]
  tech: ["JavaScript", "Node.js"]
  builtWith: Vanilla JavaScript on Node.js built-ins
---

- Browses, searches and filters food by type and storage location, with running-low flags, a shopping list and JSON backups.
- Scans shelf photos with Gemini or Anthropic when an API key is set, and lets you review the proposed changes, then apply or undo them.
- Stores the inventory and uploaded photos on your own computer, stripping EXIF and GPS metadata from photos before saving.
- Runs on Node.js built-ins with no external runtime dependencies; only photo scanning needs an API key and an outside service.
