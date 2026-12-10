/**
 * Synced blocks are expanded at every occurrence in the destination page.
 * No separate notes or Obsidian embeds are created for synced-block content.
 */
import '../shims/dom';
import '../shims/runtime';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';

import { NotionAPIImporter } from '../../src/formats/notion-api';
import { DuplicateHandling } from '../../src/format-importer';
import { ImportContext } from '../../src/import-context';

import { answerRequests } from '../shims/obsidian';
import { MemoryVault, memoryApp } from '../shims/vault';

interface Workspace {
	pages: Record<string, unknown>;
	blocks: Record<string, { results: unknown[], has_more: boolean, next_cursor: string | null }>;
}

const workspace = JSON.parse(
	nodeFs.readFileSync(nodePath.join(__dirname, 'synced-workspace.json'), 'utf8')
) as Workspace;

const PAGE = '10000000-0000-4000-8000-000000000201';
const FIRST_BLOCK = '30000000-0000-4000-8000-000000000201';
const SECOND_BLOCK = '30000000-0000-4000-8000-000000000202';
const QUESTIONS_DB = '60000000-0000-4000-8000-000000000201';
const EMPTY = { object: 'list', results: [], has_more: false, next_cursor: null };
const DIAGRAM = 'handbook-diagram.png';
const PAGE_NOTE = 'Notion/Handbook/Handbook.md';
const CHILD_NOTE = 'Notion/Handbook/Chapter one.md';
const NESTED_NOTE = 'Nested in a synced block.md';
const fetched: string[] = [];

answerRequests(request => {
	fetched.push(request.url);
	return { status: 200, arrayBuffer: new Uint8Array([137, 80, 78, 71]).buffer, text: '', headers: {} } as never;
});

class ImportingSyncedBlocks extends NotionAPIImporter {
	readonly databasesAsked: string[] = [];

	answerFromFixture(): void {
		this.notionClient = {
			pages: {
				retrieve: async ({ page_id }: { page_id: string }) => workspace.pages[page_id],
			},
			blocks: {
				children: {
					list: async ({ block_id }: { block_id: string }) => workspace.blocks[block_id] ?? EMPTY,
				},
				retrieve: async ({ block_id }: { block_id: string }) => {
					for (const { results } of Object.values(workspace.blocks)) {
						const block = (results as { id: string }[]).find(candidate => candidate.id === block_id);
						if (block) return block;
					}
					throw new Error(`no block ${block_id} in the fixture`);
				},
			},
		} as never;
	}

	importPage(ctx: ImportContext): Promise<void> {
		return this.fetchAndImportPage({ ctx, pageId: PAGE, parentPath: 'Notion' });
	}

	async finishSyncedBlocks(ctx: ImportContext): Promise<void> {
		await this.reachSyncedChildren(ctx);
		await this.replaceSyncedChildPlaceholders(ctx);
	}

	protected importTopLevelDatabase(ctx: ImportContext, databaseId: string, parentPath: string): Promise<void> {
		this.databasesAsked.push(databaseId);
		return super.importTopLevelDatabase(ctx, databaseId, parentPath);
	}
}

async function importWorkspace(): Promise<{ vault: MemoryVault, ctx: ImportContext, subject: ImportingSyncedBlocks }> {
	const vault = new MemoryVault();
	await vault.createFolder('Notion');
	const subject = new ImportingSyncedBlocks(memoryApp(vault), { sourceEl: null, optionsEl: null } as never);
	subject.duplicateHandling = DuplicateHandling.Skip;
	subject.saveSourceId = true;
	subject.answerFromFixture();
	subject.indexImportedNotes();

	const ctx = new ImportContext();
	await subject.importPage(ctx);
	await subject.finishSyncedBlocks(ctx);
	return { vault, ctx, subject };
}

const markdownPaths = (vault: MemoryVault) => vault.paths().filter(path => path.endsWith('.md')).sort();
const readPage = (vault: MemoryVault) => String(vault.contents.get(PAGE_NOTE) ?? '');
const occurrences = (value: string, needle: string) => value.split(needle).length - 1;

test('inlines each original synced block in the destination note', async () => {
	const { vault } = await importWorkspace();
	const page = readPage(vault);

	assert.match(page, /How we work\./);
	assert.match(page, /Who to ask\./);
	assert.ok(vault.paths().includes(CHILD_NOTE), 'the page directly under the destination is imported');
	assert.ok(vault.paths().includes(NESTED_NOTE), 'the page nested inside a synced block is imported');
	assert.ok(vault.paths().includes(DIAGRAM), 'attachments inside synced blocks are downloaded');
	assert.match(page, /handbook-diagram\.png/);
	assert.match(page, /Chapter one/);
	assert.match(page, /Nested in a synced block/);
	assert.match(page, /Questions/);
	assert.ok(!markdownPaths(vault).some(path => /Handbook synced block/i.test(path)), 'no separate synced-block notes are created');
	assert.doesNotMatch(page, /!\[\[[^\]]*synced block/i, 'no synced-block embeds are emitted');
});

test('a synced copy repeats the original content inline at its own position', async () => {
	const originalResults = workspace.blocks[PAGE].results;
	workspace.blocks[PAGE].results = [
		...originalResults,
		{
			object: 'block',
			id: '30000000-0000-4000-8000-000000000203',
			type: 'synced_block',
			has_children: false,
			archived: false,
			synced_block: { synced_from: { type: 'block_id', block_id: FIRST_BLOCK } },
		},
		{
			object: 'block',
			id: '30000000-0000-4000-8000-000000000204',
			type: 'synced_block',
			has_children: false,
			archived: false,
			synced_block: { synced_from: { type: 'block_id', block_id: SECOND_BLOCK } },
		},
	];
	try {
		const { vault } = await importWorkspace();
		const page = readPage(vault);
		assert.equal(occurrences(page, 'How we work.'), 2);
		assert.equal(occurrences(page, 'Who to ask.'), 2);
		assert.equal(occurrences(page, 'Nested in a synced block'), 2);
		assert.equal(occurrences(page, 'Questions'), 2);
		assert.doesNotMatch(page, /SYNCED_CHILD_PAGE:/, 'all repeated child-page placeholders are replaced');
		assert.doesNotMatch(page, /SYNCED_CHILD_DATABASE:/, 'all repeated database placeholders are replaced');
		assert.ok(!markdownPaths(vault).some(path => /Handbook synced block/i.test(path)));
	}
	finally {
		workspace.blocks[PAGE].results = originalResults;
	}
});

test('a database inside a synced block is imported and linked from the destination note', async () => {
	const { vault, subject } = await importWorkspace();
	assert.deepEqual(subject.databasesAsked, [QUESTIONS_DB]);
	assert.match(readPage(vault), /Questions/);
});

test('nested synced-block cycles are stopped without creating an embed', async () => {
	const originalResults = workspace.blocks[FIRST_BLOCK].results;
	workspace.blocks[FIRST_BLOCK].results = [
		...originalResults,
		{
			object: 'block',
			id: '30000000-0000-4000-8000-000000000299',
			type: 'synced_block',
			has_children: false,
			archived: false,
			synced_block: { synced_from: { type: 'block_id', block_id: FIRST_BLOCK } },
		},
	];
	try {
		const { vault } = await importWorkspace();
		const page = readPage(vault);
		assert.match(page, /Skipped cyclic synced block/);
		assert.ok(!markdownPaths(vault).some(path => /synced block/i.test(path)));
		assert.doesNotMatch(page, /!\[\[[^\]]*synced block/i);
	}
	finally {
		workspace.blocks[FIRST_BLOCK].results = originalResults;
	}
});
