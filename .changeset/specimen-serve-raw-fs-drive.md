---
"@lushly-dev/specimen": patch
---

On Windows, `serveSpecimens` loads a raw `/@fs/` file, such as a JSON, image or font fetched by URL, when the project is on another drive than the working directory. Vite's own handler drops the drive and looked on the wrong one; Specimen now serves those files itself under the same `fs.allow` and `fs.deny`, applied to the path named and to a link's target, and refuses a name ending in a dot or a space, which Windows would read as the name without it (#4159).
