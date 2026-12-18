#!/usr/bin/env bun
// The shipped recipe fragment for connectome agents, next/config/agent-framework.recipe.json, loaded as connectome-host loads
// a recipe: merged into a recipe of its own, checked by the host's validateRecipe, and its servers listed by operatorServers,
// the list the host's start hands agent-framework. It prints that list as JSON, which agent-framework.mjs runs.
//
//   CONNECTOME_HOST=/path/to/connectome-host bun next/acceptance/connectome-recipe.ts
//
// A key the host doesn't read fails the check: validateRecipe only warns of one, and then ignores it.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const HOST = process.env.CONNECTOME_HOST ?? ''
if (!fs.existsSync(path.join(HOST, 'src/recipe.ts'))) {
  console.error(`connectome-host not found at ${HOST || '(CONNECTOME_HOST unset)'}`)
  process.exit(2)
}
const { unknownRecipeKeys, validateRecipe } = await import(path.join(HOST, 'src/recipe.ts'))
const { operatorServers } = await import(path.join(HOST, 'src/mcpl-config.ts'))

const fragment = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, '../config/agent-framework.recipe.json'), 'utf8'))
const raw = { ...fragment, name: 'tsm-acceptance', agent: {} }
const unknown: string[] = unknownRecipeKeys(raw)
if (unknown.length) {
  console.error(`the recipe has keys connectome-host does not read: ${unknown.join(', ')}`)
  process.exit(1)
}
const recipe = validateRecipe(raw)
// No mcpl-servers.json: the recipe's entries alone.
const none = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tsm-accept-recipe-')), 'mcpl-servers.json')
console.log(JSON.stringify(operatorServers(recipe, none)))
