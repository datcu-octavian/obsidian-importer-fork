/**
 * The Notion API conversion, outside Obsidian.
 *
 * The importer reads a workspace over the API rather than an export, so the
 * fixture is a saved set of responses: a page's blocks, and the children of
 * every block that has them, each shaped as GET /v1/blocks/{id}/children
 * returns it. The client here answers out of that rather than over the network.
 *
 * What is recorded is the markdown the blocks convert to. Attachments and links
 * to other pages need a vault, so the fixture stays clear of them; the parts
 * that do reach a vault are the importer's, not the conversion's.
 *
 * tests/notion-api/live.test.ts checks the fixture's shape against the real
 * API, for when Notion changes what it returns.
 */
import '../shims/runtime';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';

import { convertBlocksToMarkdown, convertHeading, convertRichText, convertSyncedBlock } from '../../src/formats/notion-api/block-converter';
import type { BlockConversionContext } from '../../src/formats/notion-api/types';
import { expectedFor, expectFile, fixtures } from '../helpers';

const FIXTURES = __dirname;

interface PageFixture {
	pageId: string;
	/** Block id -> the children endpoint's answer for it. */
	blocks: Record<string, { results: unknown[], has_more: boolean, next_cursor: string | null }>;
}

/** Reports nothing and cancels nothing, which is all the conversion asks of it. */
const REPORTER = {
	isCancelled: () => false,
	shouldStop: async () => false,
	status: () => {},
	reportNoteSuccess: () => {},
	reportAttachmentSuccess: () => {},
	reportSkipped: () => {},
	reportFailed: (name: string, reason?: unknown) => assert.fail(`${name}: ${reason}`),
};

/** The API, answering out of the fixture. */
function client(page: PageFixture) {
	return {
		blocks: {
			children: {
				list: async ({ block_id }: { block_id: string }) => {
					const children = page.blocks[block_id];
					if (!children) return { object: 'list', results: [], has_more: false, next_cursor: null };
					return children;
				},
			},
			retrieve: async ({ block_id }: { block_id: string }) => {
				for (const { results } of Object.values(page.blocks)) {
					const block = (results as { id: string }[]).find(b => b.id === block_id);
					if (block) return block;
				}
				throw new Error(`no block ${block_id} in the fixture`);
			},
		},
	};
}

function context(page: PageFixture, options: Partial<BlockConversionContext> = {}): BlockConversionContext {
	return {
		ctx: REPORTER,
		client: client(page),
		currentFolderPath: 'Notion',
		currentFilePath: 'Notion/Example page.md',
		downloadExternalAttachments: false,
		listCounters: new Map(),
		blocksCache: new Map(),
		...options,
	} as unknown as BlockConversionContext;
}

// Only the page fixtures: a database fixture lives here too, and is driven by
// database.test.ts rather than as a page's blocks
const pages = fixtures(FIXTURES, '.json').filter(fixture =>
	'pageId' in JSON.parse(nodeFs.readFileSync(fixture.path, 'utf8')));

test('there are pages to convert', () => {
	assert.ok(pages.length > 0, 'expected at least one .json in tests/notion-api');
});

for (const fixture of pages) {
	test(`converts ${fixture.name}`, async () => {
		const page = JSON.parse(nodeFs.readFileSync(fixture.path, 'utf8')) as PageFixture;
		const blocks = page.blocks[page.pageId]?.results;
		assert.ok(blocks?.length, 'the page should have blocks');

		const markdown = await convertBlocksToMarkdown(blocks as never, context(page));

		expectFile(markdown, expectedFor(fixture, `${nodePath.basename(fixture.name, '.json')}.md`), fixture.name);
	});
}

test('writes one line between blocks when asked to', async () => {
	const fixture = pages[0];
	const page = JSON.parse(nodeFs.readFileSync(fixture.path, 'utf8')) as PageFixture;
	const blocks = page.blocks[page.pageId].results;

	const spaced = await convertBlocksToMarkdown(blocks as never, context(page));
	const tight = await convertBlocksToMarkdown(blocks as never, context(page, { singleLineBreaks: true }));

	assert.ok(tight.length < spaced.length, 'single line breaks should produce a shorter note');
	assert.doesNotMatch(tight, /\n\n\n/);
});

test('ends a toggle heading\'s list before the block that follows its section', async () => {
	const fixture = pages.find(page => page.name === 'toggle-headings-page.json');
	assert.ok(fixture, 'expected toggle-headings-page.json in tests/notion-api');
	const page = JSON.parse(nodeFs.readFileSync(fixture.path, 'utf8')) as PageFixture;
	const blocks = page.blocks[page.pageId].results;

	const tight = await convertBlocksToMarkdown(blocks as never, context(page, { singleLineBreaks: true }));

	assert.match(tight, /^# Tasks\nThings to do this week\.\n- Write the report\n- Send it\n\nA paragraph after the section\.\n# Outer section\n/);
});


test('keeps dividers directly below headings without a blank line', async () => {
	const fixture = pages[0];
	const page = JSON.parse(nodeFs.readFileSync(fixture.path, 'utf8')) as PageFixture;
	const blocks = [
		{
			object: 'block',
			id: 'heading',
			type: 'heading_1',
			has_children: false,
			heading_1: { rich_text: [{ type: 'text', plain_text: 'Comments & Connections:', text: { content: 'Comments & Connections:' } }] },
		},
		{
			object: 'block',
			id: 'divider',
			type: 'divider',
			has_children: false,
			divider: {},
		},
	];

	assert.equal(
		await convertBlocksToMarkdown(blocks as never, context(page)),
		'# Comments & Connections:\n---',
	);
	assert.equal(
		await convertBlocksToMarkdown(blocks as never, context(page, { singleLineBreaks: true })),
		'# Comments & Connections:\n---',
	);
});

test('converts Notion toggles to plain H1 headings and keeps their children inline', async () => {
	const toggle = {
		object: 'block',
		id: 'toggle-parent',
		type: 'toggle',
		has_children: true,
		toggle: {
			rich_text: [{
				type: 'text',
				plain_text: 'Parent toggle',
				text: { content: 'Parent toggle' },
				annotations: { bold: true },
			}],
		},
	};
	const paragraph = {
		object: 'block',
		id: 'toggle-paragraph',
		type: 'paragraph',
		has_children: false,
		paragraph: { rich_text: [{ type: 'text', plain_text: 'Content inside toggle', text: { content: 'Content inside toggle' } }] },
	};
	const nestedToggle = {
		object: 'block',
		id: 'toggle-nested',
		type: 'toggle',
		has_children: true,
		toggle: {
			rich_text: [{
				type: 'text',
				plain_text: 'Nested toggle',
				text: { content: 'Nested toggle' },
				annotations: { italic: true },
			}],
		},
	};
	const nestedParagraph = {
		object: 'block',
		id: 'toggle-nested-paragraph',
		type: 'paragraph',
		has_children: false,
		paragraph: { rich_text: [{ type: 'text', plain_text: 'Nested content', text: { content: 'Nested content' } }] },
	};
	const page: PageFixture = {
		pageId: 'toggle-page',
		blocks: {
			'toggle-page': { results: [toggle], has_more: false, next_cursor: null },
			'toggle-parent': { results: [paragraph, nestedToggle], has_more: false, next_cursor: null },
			'toggle-nested': { results: [nestedParagraph], has_more: false, next_cursor: null },
		},
	};

	const markdown = await convertBlocksToMarkdown(
		page.blocks[page.pageId].results as never,
		context(page),
	);
	assert.equal(
		markdown,
		'# Parent toggle\nContent inside toggle\n\n# Nested toggle\nNested content',
	);
	assert.ok(!markdown.includes('> [!note]'), 'toggles should not be imported as callouts');

	const tight = await convertBlocksToMarkdown(
		page.blocks[page.pageId].results as never,
		context(page, { singleLineBreaks: true }),
	);
	assert.equal(
		tight,
		'# Parent toggle\nContent inside toggle\n# Nested toggle\nNested content',
	);
});

test('renders a bullet with a quote child as a text paragraph followed by a blockquote', async () => {
	const bullet = {
		object: 'block',
		id: 'bullet-with-quote',
		type: 'bulleted_list_item',
		has_children: true,
		bulleted_list_item: {
			rich_text: [
				{ type: 'text', plain_text: 'Excellent explanation of bhava: ', text: { content: 'Excellent explanation of bhava: ' }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' } },
				{ type: 'text', plain_text: 'desire → world becomes defined by this desire → consumer of ice-cream → producer of resources to bring that ice-cream to your sense.', text: { content: 'desire → world becomes defined by this desire → consumer of ice-cream → producer of resources to bring that ice-cream to your sense.' }, annotations: { bold: true, italic: false, strikethrough: false, underline: false, code: false, color: 'default' } },
			],
		},
	};
	const quote = {
		object: 'block',
		id: 'quote-inside-bullet',
		type: 'quote',
		has_children: false,
		quote: {
			rich_text: [
				{ type: 'text', plain_text: '"', text: { content: '"' }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' } },
				{ type: 'text', plain_text: 'Small-scale becomings fuel the process on both scales.', text: { content: 'Small-scale becomings fuel the process on both scales.' }, annotations: { bold: true, italic: false, strikethrough: false, underline: false, code: false, color: 'default' } },
				{ type: 'text', plain_text: ' They begin to move out of your imagination into the world when you fasten on a desire to the point of acting on it. Say that you have a desire for chocolate ice cream. Your world then becomes defined by the desire: It consists of anything that either helps you obtain the ice cream or gets in the way. Anything or any people irrelevant to the desire fall into the background of your world at that time." (Thanissaro, 2018, p. 9)', text: { content: ' They begin to move out of your imagination into the world when you fasten on a desire to the point of acting on it. Say that you have a desire for chocolate ice cream. Your world then becomes defined by the desire: It consists of anything that either helps you obtain the ice cream or gets in the way. Anything or any people irrelevant to the desire fall into the background of your world at that time." (Thanissaro, 2018, p. 9)' }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' } },
			],
		},
	};
	const page: PageFixture = {
		pageId: 'bullet-quote-page',
		blocks: {
			'bullet-quote-page': { results: [bullet], has_more: false, next_cursor: null },
			'bullet-with-quote': { results: [quote], has_more: false, next_cursor: null },
		},
	};
	const expected = 'Excellent explanation of bhava: **desire → world becomes defined by this desire → consumer of ice-cream → producer of resources to bring that ice-cream to your sense.**\n\n> "**Small-scale becomings fuel the process on both scales.** They begin to move out of your imagination into the world when you fasten on a desire to the point of acting on it. Say that you have a desire for chocolate ice cream. Your world then becomes defined by the desire: It consists of anything that either helps you obtain the ice cream or gets in the way. Anything or any people irrelevant to the desire fall into the background of your world at that time." (Thanissaro, 2018, p. 9)';

	assert.equal(
		await convertBlocksToMarkdown(page.blocks[page.pageId].results as never, context(page)),
		expected,
	);
	assert.equal(
		await convertBlocksToMarkdown(page.blocks[page.pageId].results as never, context(page, { singleLineBreaks: true })),
		expected,
	);

	const ordinaryBullet = {
		...bullet,
		id: 'ordinary-bullet',
		bulleted_list_item: { rich_text: [{ type: 'text', plain_text: 'Ordinary bullet', text: { content: 'Ordinary bullet' } }] },
	};
	const nestedParagraph = {
		object: 'block',
		id: 'nested-paragraph',
		type: 'paragraph',
		has_children: false,
		paragraph: { rich_text: [{ type: 'text', plain_text: 'Nested paragraph', text: { content: 'Nested paragraph' } }] },
	};
	const ordinaryPage: PageFixture = {
		pageId: 'ordinary-bullet-page',
		blocks: {
			'ordinary-bullet-page': { results: [ordinaryBullet], has_more: false, next_cursor: null },
			'ordinary-bullet': { results: [nestedParagraph], has_more: false, next_cursor: null },
		},
	};
	assert.equal(
		await convertBlocksToMarkdown(ordinaryPage.blocks[ordinaryPage.pageId].results as never, context(ordinaryPage)),
		'- Ordinary bullet\n    Nested paragraph',
	);
});

test('renders a numbered item with a quote child as a text paragraph followed by a blockquote', async () => {
	const numberedItem = {
		object: 'block',
		id: 'numbered-item-with-quote',
		type: 'numbered_list_item',
		has_children: true,
		numbered_list_item: {
			rich_text: [
				{
					type: 'text',
					plain_text: 'Essential knowledge, in Zen doctrine, can be transmitted only from mind\nto mind, not through the written or spoken word. ',
					text: { content: 'Essential knowledge, in Zen doctrine, can be transmitted only from mind\nto mind, not through the written or spoken word. ' },
					annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' },
				},
				{
					type: 'text',
					plain_text: 'That’s because misinterpretation occurs very often.',
					text: { content: 'That’s because misinterpretation occurs very often.' },
					annotations: { bold: true, italic: false, strikethrough: false, underline: false, code: false, color: 'default' },
				},
			],
		},
	};
	const quote = {
		object: 'block',
		id: 'quote-inside-numbered-item',
		type: 'quote',
		has_children: false,
		quote: {
			rich_text: [{
				type: 'text',
				plain_text: 'Japanese sword makers and appraisers have traditionally talked about the aura-enshrouded “soul” of a blade in only the vaguest, most mystical terms. Nowadays, however, younger sword makers have studied and become quite clinical about the exact furnace temperatures, metal/chemical admixtures, and moment when the “nature”—the flexibility, rigidity, hardness, etc.—or “soul” of the blade is actually created. (18)',
				text: { content: 'Japanese sword makers and appraisers have traditionally talked about the aura-enshrouded “soul” of a blade in only the vaguest, most mystical terms. Nowadays, however, younger sword makers have studied and become quite clinical about the exact furnace temperatures, metal/chemical admixtures, and moment when the “nature”—the flexibility, rigidity, hardness, etc.—or “soul” of the blade is actually created. (18)' },
				annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' },
			}],
		},
	};
	const page: PageFixture = {
		pageId: 'numbered-quote-page',
		blocks: {
			'numbered-quote-page': { results: [numberedItem], has_more: false, next_cursor: null },
			'numbered-item-with-quote': { results: [quote], has_more: false, next_cursor: null },
		},
	};
	const expected = 'Essential knowledge, in Zen doctrine, can be transmitted only from mind\nto mind, not through the written or spoken word. **That’s because misinterpretation occurs very often.**\n> Japanese sword makers and appraisers have traditionally talked about the aura-enshrouded “soul” of a blade in only the vaguest, most mystical terms. Nowadays, however, younger sword makers have studied and become quite clinical about the exact furnace temperatures, metal/chemical admixtures, and moment when the “nature”—the flexibility, rigidity, hardness, etc.—or “soul” of the blade is actually created. (18)';

	assert.equal(
		await convertBlocksToMarkdown(page.blocks[page.pageId].results as never, context(page)),
		expected,
	);
	assert.equal(
		await convertBlocksToMarkdown(page.blocks[page.pageId].results as never, context(page, { singleLineBreaks: true })),
		expected,
	);

	const ordinaryItem = {
		...numberedItem,
		id: 'ordinary-numbered-item',
		numbered_list_item: { rich_text: [{ type: 'text', plain_text: 'Ordinary numbered item', text: { content: 'Ordinary numbered item' } }] },
	};
	const nestedParagraph = {
		object: 'block',
		id: 'nested-numbered-paragraph',
		type: 'paragraph',
		has_children: false,
		paragraph: { rich_text: [{ type: 'text', plain_text: 'Nested paragraph', text: { content: 'Nested paragraph' } }] },
	};
	const ordinaryPage: PageFixture = {
		pageId: 'ordinary-numbered-page',
		blocks: {
			'ordinary-numbered-page': { results: [ordinaryItem], has_more: false, next_cursor: null },
			'ordinary-numbered-item': { results: [nestedParagraph], has_more: false, next_cursor: null },
		},
	};
	assert.equal(
		await convertBlocksToMarkdown(ordinaryPage.blocks[ordinaryPage.pageId].results as never, context(ordinaryPage)),
		'1. Ordinary numbered item\n    Nested paragraph',
	);
});

test('keeps boundary whitespace outside rich-text formatting', () => {
	const richText = (plain_text: string, annotations: Record<string, unknown>) => ({
		type: 'text',
		plain_text,
		text: { content: plain_text },
		annotations: {
			bold: false, italic: false, strikethrough: false, underline: false, code: false,
			color: 'default', ...annotations,
		},
	});

	assert.equal(convertRichText([
		richText('characteristics ', { italic: true }),
		richText('as a rule. ', { bold: true }),
		richText('any ', { italic: true }),
		richText('tool', {}),
	] as never), '*characteristics* **as a rule.** *any* tool');

	assert.equal(convertRichText([
		richText('  ', { bold: true, italic: true }),
		richText('linked text ', { bold: true }),
	] as never), '  **linked text** ');

	assert.equal(convertRichText([
		richText('Etymology', { bold: true, underline: true }),
		richText(' ', { bold: true }),
		richText('= a- (not) + daman (not to tame) → “that which is untameable”', {}),
	] as never), '**Etymology** = a- (not) + daman (not to tame) → “that which is untameable”');

	assert.equal(convertRichText([
		richText('Underlined only', { underline: true }),
	] as never), 'Underlined only');

	assert.equal(convertRichText([
		{ ...richText(' linked text ', { italic: true }), href: 'https://example.com' },
	] as never), ' [*linked text*](https://example.com) ');
});

test('all Notion API heading levels become plain H1 headings', () => {
	const block = {
		type: 'heading_4',
		heading_4: {
			rich_text: [{
				type: 'text',
				plain_text: 'Why this assertion:',
				annotations: { bold: true, italic: true },
				text: { content: 'Why this assertion:' },
			}],
		},
	};
	assert.equal(convertHeading(block as never, { indentLevel: 0 } as BlockConversionContext), '# Why this assertion:');
});

test('expands a synced block inline instead of creating a separate note', async () => {
	const paragraph = {
		object: 'block',
		id: 'child-paragraph',
		type: 'paragraph',
		has_children: false,
		paragraph: { rich_text: [{ type: 'text', plain_text: 'Inline synced content', text: { content: 'Inline synced content' } }] },
	};
	const block = {
		id: 'synced-id',
		type: 'synced_block',
		has_children: true,
		synced_block: { synced_from: null },
	};
	const syncedContext = {
		ctx: REPORTER,
		client: {
			blocks: {
				retrieve: async () => block,
				children: { list: async () => ({ object: 'list', results: [paragraph], has_more: false, next_cursor: null }) },
			},
		},
		currentFolderPath: 'Notion',
		currentFilePath: 'Notion/Example.md',
		downloadExternalAttachments: false,
		blocksCache: new Map(),
	} as unknown as BlockConversionContext;

	const markdown = await convertSyncedBlock(block as never, syncedContext);

	assert.equal(markdown, 'Inline synced content');
	assert.doesNotMatch(markdown, /!\[\[/, 'the synced content is not an Obsidian embed');
});

test('reports an unavailable original synced block without throwing', async () => {
	const failures: string[] = [];
	const syncedContext = {
		ctx: {
			...REPORTER,
			reportFailed: (name: string, reason?: unknown) => failures.push(`${name}: ${String(reason)}`),
		},
		client: { blocks: { retrieve: async () => { throw new Error('not found'); } } },
		currentFolderPath: 'Notion',
		currentFilePath: 'Notion/Example.md',
		downloadExternalAttachments: false,
	} as unknown as BlockConversionContext;
	const block = {
		id: 'missing-id',
		type: 'synced_block',
		has_children: true,
		synced_block: { synced_from: null },
	};

	const markdown = await convertSyncedBlock(block as never, syncedContext);

	assert.match(markdown, /Failed to expand synced block/);
	assert.equal(failures.length, 1);
});

test('uses the original block for a synced copy', async () => {
	const original = {
		id: 'original-id',
		type: 'synced_block',
		has_children: true,
		synced_block: { synced_from: null },
	};
	const copy = {
		id: 'copy-id',
		type: 'synced_block',
		has_children: false,
		synced_block: { synced_from: { type: 'block_id', block_id: 'original-id' } },
	};
	const paragraph = {
		object: 'block', id: 'child-paragraph', type: 'paragraph', has_children: false,
		paragraph: { rich_text: [{ type: 'text', plain_text: 'Original content', text: { content: 'Original content' } }] },
	};
	const syncedContext = {
		ctx: REPORTER,
		client: {
			blocks: {
				retrieve: async ({ block_id }: { block_id: string }) => {
					assert.equal(block_id, 'original-id');
					return original;
				},
				children: { list: async () => ({ object: 'list', results: [paragraph], has_more: false, next_cursor: null }) },
			},
		},
		currentFolderPath: 'Notion',
		currentFilePath: 'Notion/Example.md',
		downloadExternalAttachments: false,
		blocksCache: new Map(),
	} as unknown as BlockConversionContext;

	assert.equal(await convertSyncedBlock(copy as never, syncedContext), 'Original content');
});

test('renders a numbered item followed by a sibling quote as a text paragraph and blockquote', async () => {
	const numberedItem = {
		object: 'block',
		id: 'numbered-item-before-sibling-quote',
		type: 'numbered_list_item',
		has_children: false,
		numbered_list_item: {
			rich_text: [
				{ type: 'text', plain_text: 'Essential knowledge, in Zen doctrine, can be transmitted only from mind\\nto mind, not through the written or spoken word. ', text: { content: 'Essential knowledge, in Zen doctrine, can be transmitted only from mind\\nto mind, not through the written or spoken word. ' }, annotations: { bold: false } },
				{ type: 'text', plain_text: 'That’s because misinterpretation occurs very often.', text: { content: 'That’s because misinterpretation occurs very often.' }, annotations: { bold: true } },
			],
		},
	};
	const quote = {
		object: 'block',
		id: 'sibling-quote-after-numbered-item',
		type: 'quote',
		has_children: false,
		quote: {
			rich_text: [{ type: 'text', plain_text: 'Japanese sword makers and appraisers have traditionally talked about the aura-enshrouded “soul” of a blade.', text: { content: 'Japanese sword makers and appraisers have traditionally talked about the aura-enshrouded “soul” of a blade.' } }],
		},
	};
	const page: PageFixture = {
		pageId: 'numbered-sibling-quote-page',
		blocks: {
			'numbered-sibling-quote-page': { results: [numberedItem, quote], has_more: false, next_cursor: null },
		},
	};
	const expected = 'Essential knowledge, in Zen doctrine, can be transmitted only from mind\\nto mind, not through the written or spoken word. **That’s because misinterpretation occurs very often.**\\n> Japanese sword makers and appraisers have traditionally talked about the aura-enshrouded “soul” of a blade.';
	assert.equal(await convertBlocksToMarkdown(page.blocks[page.pageId].results as never, context(page)), expected);
	assert.equal(await convertBlocksToMarkdown(page.blocks[page.pageId].results as never, context(page, { singleLineBreaks: true })), expected);
});
