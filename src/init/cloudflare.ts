import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isSensitive } from '../config.js'
import { arca } from '../hint.js'
import { plural } from '../util.js'
import { declareSecrets, findWranglerConfig, planSecrets } from '../wrangler.js'
import { isBuildScript, isWrapped, unwrapped } from './scripts.js'
import { ok, step, warn, type Note, type Plan, type Step } from './step.js'

/** Wrangler gives the Worker only the env vars its config declares as secrets. */
export const wranglerSecrets: Step = {
  plan(project): Plan {
    const { root } = project
    const secrets = Object.entries(project.config().vars).filter(([, d]) => isSensitive(d)).map(([k]) => k)
    const wrangler = findWranglerConfig(root)
    const cloudflare = project.cloudflare()
    const devVars =
      (wrangler || cloudflare) && existsSync(join(root, '.dev.vars'))
        ? [warn(`.dev.vars exists, so Wrangler reads only that file and ignores arca's values. Move its secrets into arca (\`${arca()} import .dev.vars\`), then delete it.`)]
        : []
    if (!secrets.length) return { notes: devVars }
    if (!wrangler) {
      if (!cloudflare) return { notes: devVars }
      const list = secrets.map((n) => `"${n}"`).join(', ')
      return { notes: [step(`No Wrangler config here. To pass arca's secrets to your Worker in dev, add "secrets": { "required": [${list}] } to a wrangler.jsonc`), ...devVars] }
    }

    const plan = planSecrets(root, wrangler, secrets)
    // Once the secrets are declared.
    const declared = (): Note[] => {
      const notes: Note[] = []
      if (plan.envs.length) {
        notes.push(step(`${plan.envs.map((e) => `env.${e}`).join(', ')} ${plan.envs.length === 1 ? "doesn't" : "don't"} inherit secrets: copy secrets.required there if you run \`wrangler dev --env <name>\``))
      }
      const scripts = project.pkg()?.scripts ?? {}
      const builds = Object.keys(scripts).filter((k) => isWrapped(scripts[k]!) && isBuildScript(unwrapped(scripts[k]!)))
      if (cloudflare && builds.length) {
        const one = builds.length === 1
        notes.push(warn(`${builds.join(', ')} ${one ? 'is' : 'are'} wrapped with arca run: with the secrets declared, the Cloudflare Vite plugin copies them into dist as .dev.vars. Unwrap ${one ? 'it' : 'them'}, and try the build with \`arca run -- vite preview\` (or \`astro preview\`).`))
      }
      return [...notes, ...devVars]
    }

    switch (plan.kind) {
      case 'invalid':
        return { notes: [warn(`${wrangler} isn't valid JSON, or its secrets field isn't an object with a required list, so arca left it alone. To pass arca's secrets to your Worker, add them under secrets.required.`), ...devVars] }
      case 'current':
        return { notes: [step(`${wrangler} declares the secrets (secrets.required), so \`wrangler dev\` gets them from arca`), ...declared()] }
      case 'manual':
        return { notes: [warn(`Add ${plan.missing.map((n) => `"${n}"`).join(', ')} to secrets.required in ${wrangler}, so \`wrangler dev\` passes them from arca to your Worker.`), ...devVars] }
      case 'add':
        return {
          notes: [],
          ask: {
            kind: 'pick',
            message: `Declare these secrets in ${wrangler} (secrets.required), so \`wrangler dev\` passes them from arca to your Worker? \`wrangler deploy\` then checks they're set on Cloudflare.`,
            options: plan.missing.map((n) => ({ value: n, label: n })),
            initial: plan.missing,
            apply(picked) {
              if (!picked.length) return devVars
              declareSecrets(root, wrangler, picked)
              return [
                ok(`Declared ${plural(picked.length, 'secret')} in ${wrangler} (secrets.required): \`wrangler dev\` passes them from arca to your Worker, and \`wrangler deploy\` checks they're set on Cloudflare (\`wrangler secret put NAME\`)`),
                ...declared(),
              ]
            },
          },
        }
    }
  },
}
