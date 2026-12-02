import {expect, test, vi} from 'vitest'

import {composeImagePinningProblem, filterTitanCatalogApps} from './titan-catalog-policy.ts'

const digest = `@sha256:${'0f'.repeat(32)}`

test.each([
	[{services: {web: {image: `nginx:1.27${digest}`}}}, undefined],
	[{services: {web: {image: `ghcr.io/ra5on/app${digest}`}, app_proxy: {environment: {APP_PORT: 80}}}}, undefined],
	[{services: {web: {image: 'nginx:1.27'}}}, "runs an image that isn't pinned by digest in web"],
	[
		{services: {web: {image: `nginx:1.27@sha256:${'0f'.repeat(31)}`}}},
		"runs an image that isn't pinned by digest in web",
	],
	[{services: {web: {image: `\${IMAGE}${digest}`}}}, "runs an image that isn't pinned by digest in web"],
	[
		{services: {web: {image: `nginx${digest}`}, db: {image: 'postgres:17'}}},
		"runs an image that isn't pinned by digest in db",
	],
	[{services: {web: {build: '.'}}}, 'builds an image in web'],
	[{services: {web: {}}}, "runs an image that isn't pinned by digest in web"],
	[
		{services: {web: {image: `nginx${digest}`, extends: {file: 'other.yml', service: 'web'}}}},
		'extends another service in web',
	],
	[{include: ['other.yml'], services: {web: {image: `nginx${digest}`}}}, 'includes other compose files'],
	[{services: {}}, 'has no services'],
	[undefined, 'has no valid docker-compose.yml'],
])('composeImagePinningProblem(%j) is %j', (compose, problem) => {
	expect(composeImagePinningProblem(compose)).toBe(problem)
})

test('filterTitanCatalogApps() keeps new apps and allowed replacements with pinned images', async () => {
	const onDrop = vi.fn()
	const apps = ['murmur', 'freshrss', 'titan-new', 'titan-unpinned', '../escape'].map((id) => ({id}))
	const kept = await filterTitanCatalogApps(apps, {
		otherCatalogIds: new Set(['murmur', 'freshrss']),
		otherCatalogsKnown: true,
		readProblem: async (id) =>
			id === 'titan-unpinned' ? "runs an image that isn't pinned by digest in web" : undefined,
		overrides: ['murmur'],
		onDrop,
	})
	expect(kept.map(({id}) => id)).toEqual(['murmur', 'titan-new'])
	expect(onDrop).toHaveBeenCalledTimes(3)
	expect(onDrop).toHaveBeenCalledWith('freshrss', 'replaces an official app without being allowed to')
	expect(onDrop).toHaveBeenCalledWith('titan-unpinned', "runs an image that isn't pinned by digest in web")
	expect(onDrop).toHaveBeenCalledWith('../escape', 'has an invalid ID')

	// While the official catalog isn't known, only the allowed replacements are kept
	const beforeOfficial = await filterTitanCatalogApps(apps, {
		otherCatalogIds: new Set(),
		otherCatalogsKnown: false,
		readProblem: async () => undefined,
		overrides: ['murmur'],
		onDrop: () => {},
	})
	expect(beforeOfficial.map(({id}) => id)).toEqual(['murmur'])
})
