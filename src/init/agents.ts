import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DENIED_LIST, RULE_TARGETS } from '../agent-rules.js'
import { arca } from '../hint.js'
import { agentsSnippet } from '../messages.js'
import { ok, step, warn, type Plan, type ProjectFolder, type Step } from './step.js'

// What init sets up for AI agents: a "Secrets (arca)" section in the files they read, and deny
// rules in the tools that take them from the project.

const MARKER = '## Secrets (arca)'
const DOCS = ['AGENTS.md', 'CLAUDE.md']

const existingDocs = (project: ProjectFolder) => DOCS.filter((f) => existsSync(join(project.root, f)))
const read = (project: ProjectFolder, f: string) => readFileSync(join(project.root, f), 'utf8')

/** Creates AGENTS.md with the section, or adds the section to the agent docs without it. */
export const agentsSection: Step = {
  plan(project): Plan {
    const docs = existingDocs(project)
    if (docs.length === 0) {
      return {
        notes: [],
        ask: {
          kind: 'confirm',
          message: 'Create AGENTS.md with a short "Secrets (arca)" section for AI agents?',
          initial: true,
          apply(yes) {
            if (!yes) return []
            writeFileSync(join(project.root, 'AGENTS.md'), `# Agent instructions\n\n${agentsSnippet()}`)
            return [ok('Created AGENTS.md with the "Secrets (arca)" section')]
          },
        },
      }
    }
    const missing = docs.filter((f) => !read(project, f).includes(MARKER))
    if (!missing.length) return { notes: [] }
    const names = missing.join(' and ')
    return {
      notes: [],
      ask: {
        kind: 'confirm',
        message: `Add a "Secrets (arca)" section to ${names}?`,
        initial: true,
        apply(yes) {
          if (!yes) return []
          for (const f of missing) {
            const text = read(project, f)
            appendFileSync(join(project.root, f), `${text.endsWith('\n') ? '' : '\n'}\n${agentsSnippet()}`)
          }
          return [ok(`Added the "Secrets (arca)" section to ${names}`)]
        },
      },
    }
  },
}

/** Sections written by an older arca version get the current text. */
export const outdatedSection: Step = {
  plan(project): Plan {
    const outdated = existingDocs(project).filter((f) => {
      const section = findSection(read(project, f))
      return section !== null && section.text.trim() !== agentsSnippet().trim()
    })
    if (!outdated.length) return { notes: [] }
    const names = outdated.join(' and ')
    return {
      notes: [],
      ask: {
        kind: 'confirm',
        message: `Update the "Secrets (arca)" section in ${names} to the current text?`,
        initial: true,
        apply(yes) {
          if (!yes) return []
          for (const f of outdated) {
            const text = read(project, f)
            const section = findSection(text)!
            const trailing = /\s*$/.exec(section.text)?.[0] ?? '\n'
            writeFileSync(join(project.root, f), text.slice(0, section.start) + agentsSnippet().trimEnd() + trailing + text.slice(section.end))
          }
          return [ok(`Updated the "Secrets (arca)" section in ${names}`)]
        },
      },
    }
  },
}

/** The arca section of an AGENTS.md: from its heading to the next heading or HTML comment block. */
function findSection(text: string): { start: number; end: number; text: string } | null {
  const start = text.indexOf(MARKER)
  if (start === -1) return null
  const rest = text.slice(start + MARKER.length)
  const next = rest.search(/\n(?=#{1,2} |<!--)/)
  const end = next === -1 ? text.length : start + MARKER.length + next + 1
  return { start, end, text: text.slice(start, end) }
}

/** Deny rules for the agent tools this project uses, and the one running init. */
export const denyRules: Step = {
  plan(project): Plan {
    const runner = arca()
    const targets = RULE_TARGETS.filter((t) => t.used(project.root) || project.agent === t.detectedAs).map((t) => ({ t, plan: t.plan(project.root, runner) }))
    const notes = targets.flatMap(({ t, plan }) => {
      if (plan.kind === 'invalid') {
        const ignored = t.agent === 'Claude Code' ? ', so Claude Code ignores it, and arca left it alone' : ', so arca left it alone'
        return [warn(`${t.file} isn't valid JSON${ignored}. Fix it and run \`${runner} init\` again to add deny rules for arca.`)]
      }
      return plan.kind === 'current' ? [step(`${t.agent} deny rules for arca are in ${t.file}`)] : []
    })
    const toAdd = targets.flatMap(({ t, plan }) => (plan.kind === 'add' ? [{ t, count: plan.count }] : []))
    if (!toAdd.length) return { notes }
    const agents = toAdd.map((x) => x.t.agent)
    const names = agents.length === 1 ? agents[0] : `${agents.slice(0, -1).join(', ')} and ${agents.at(-1)}`
    return {
      notes,
      ask: {
        kind: 'confirm',
        message: `Add deny rules for ${names} (${toAdd.map((x) => x.t.file).join(', ')}), so ${agents.length === 1 ? "it doesn't" : "they don't"} try \`arca ${DENIED_LIST}\`? (arca refuses those for agents anyway)`,
        initial: true,
        apply(yes) {
          if (!yes) return []
          return toAdd.map(({ t, count }) => {
            t.apply(project.root, runner)
            return ok(t.done(count))
          })
        },
      },
    }
  },
}
