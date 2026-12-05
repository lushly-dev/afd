/**
 * Renders a module's exports for the exported-API report (scripts/release/api-report.mjs, #4146):
 * one line per export at column 0, its members tab-indented below it, each signature printed by
 * the TypeScript 6 checker. api-report-diff.mjs reads the lines back.
 *
 * `getTypeOnlyAliasDeclaration`, `ts.getCheckFlags` and `ts.CheckFlags` are TypeScript-internal;
 * `@typescript/typescript6` is the last JavaScript compiler line, so they no longer move, and the
 * tests fail if one goes.
 */
import ts from '@typescript/typescript6';

const FLAGS =
	ts.TypeFormatFlags.NoTruncation |
	ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope |
	ts.TypeFormatFlags.UseSingleQuotesForStringLiteralType;
/** Marks a value (class, enum, function, constant) exported for its type alone. */
export const TYPE_ONLY = '/* type-only */ ';
/** Sorts the same on every machine, unlike `localeCompare`. */
export const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const fail = (message) => {
	throw new Error(message);
};

const isPrivate = (node) =>
	(node.name && ts.isPrivateIdentifier(node.name)) ||
	(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Private) !== 0;

function modifiers(node) {
	const flags = ts.getCombinedModifierFlags(node);
	const out = [];
	if (flags & ts.ModifierFlags.Protected) out.push('protected');
	if (flags & ts.ModifierFlags.Static) out.push('static');
	if (flags & ts.ModifierFlags.Abstract) out.push('abstract');
	if (flags & ts.ModifierFlags.Readonly) out.push('readonly');
	return out.length ? `${out.join(' ')} ` : '';
}

function typeParameters(checker, node) {
	const params = ts.getEffectiveTypeParameterDeclarations(node);
	if (!params.length) return '';
	const text = params.map((param) => {
		let out = param.name.text;
		if (param.constraint)
			out += ` extends ${checker.typeToString(checker.getTypeFromTypeNode(param.constraint), node, FLAGS)}`;
		if (param.default)
			out += ` = ${checker.typeToString(checker.getTypeFromTypeNode(param.default), node, FLAGS)}`;
		return out;
	});
	return `<${text.join(', ')}>`;
}

function heritage(checker, node) {
	const out = [];
	for (const clause of node.heritageClauses ?? []) {
		const word = clause.token === ts.SyntaxKind.ExtendsKeyword ? 'extends' : 'implements';
		const types = clause.types.map((type) =>
			checker.typeToString(checker.getTypeAtLocation(type), node, FLAGS)
		);
		out.push(`${word} ${types.join(', ')}`);
	}
	return out.length ? ` ${out.join(' ')}` : '';
}

const memberName = (checker, node) => {
	if (!node.name) return '';
	if (ts.isComputedPropertyName(node.name)) {
		const symbol = checker.getSymbolAtLocation(node.name);
		if (!symbol) return node.name.getText();
		const text = checker.symbolToString(symbol);
		return text.startsWith('[') ? text : `[${text}]`;
	}
	return node.name.getText();
};

/** A signature's parameter list, `(a: string, b?: number)`, with no return type. */
function parameterList(checker, signature, context) {
	const params = signature.parameters.map((param) => {
		const decl = param.valueDeclaration;
		const rest = decl && ts.isParameter(decl) && decl.dotDotDotToken ? '...' : '';
		const optional =
			decl && ts.isParameter(decl) && !rest && (decl.questionToken || decl.initializer) ? '?' : '';
		const type = checker.getTypeOfSymbolAtLocation(param, context);
		return `${rest}${param.name}${optional}: ${checker.typeToString(type, context, FLAGS)}`;
	});
	return `(${params.join(', ')})`;
}

/** One line per member of an interface, type literal or class body, as `[key, text]`. */
function renderMembers(checker, members, context) {
	const out = [];
	for (const member of members) {
		if (
			isPrivate(member) ||
			ts.isClassStaticBlockDeclaration(member) ||
			ts.isSemicolonClassElement(member) ||
			// A class's constructors are rendered from its construct signatures.
			ts.isConstructorDeclaration(member)
		)
			continue;
		const mods = modifiers(member);
		const name = memberName(checker, member);
		const optional = member.questionToken ? '?' : '';
		const isStatic = (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) !== 0;
		const key = (base) => (isStatic ? `static ${base}` : base);
		const signature = (decl) =>
			checker.signatureToString(checker.getSignatureFromDeclaration(decl), context, FLAGS);
		if (ts.isPropertySignature(member) || ts.isPropertyDeclaration(member)) {
			// The declared type where there is one: the symbol's type adds `| undefined` to `name?`.
			const type = member.type
				? checker.getTypeFromTypeNode(member.type)
				: checker.getTypeOfSymbolAtLocation(checker.getSymbolAtLocation(member.name), member);
			out.push([
				key(name),
				`${mods}${name}${optional}: ${checker.typeToString(type, context, FLAGS)};`,
			]);
		} else if (ts.isMethodSignature(member) || ts.isMethodDeclaration(member)) {
			out.push([key(name), `${mods}${name}${optional}${signature(member)};`]);
		} else if (ts.isCallSignatureDeclaration(member)) {
			out.push(['()', `${signature(member)};`]);
		} else if (ts.isConstructSignatureDeclaration(member)) {
			out.push(['new()', `new ${signature(member)};`]);
		} else if (ts.isIndexSignatureDeclaration(member)) {
			const param = member.parameters[0];
			const keyType = checker.typeToString(checker.getTypeFromTypeNode(param.type), context, FLAGS);
			const value = checker.typeToString(checker.getTypeFromTypeNode(member.type), context, FLAGS);
			out.push([key(`[${keyType}]`), `${mods}[${param.name.getText()}: ${keyType}]: ${value};`]);
		} else if (ts.isGetAccessorDeclaration(member)) {
			out.push([key(`get ${name}`), `${mods}get ${name}${signature(member)};`]);
		} else if (ts.isSetAccessorDeclaration(member)) {
			out.push([
				key(`set ${name}`),
				`${mods}set ${name}${signature(member).replace(/: void$/, '')};`,
			]);
		} else fail(`unhandled member kind ${ts.SyntaxKind[member.kind]} (${name})`);
	}
	// Overloads share a key; keep them together in declaration order.
	const grouped = new Map();
	for (const [k, text] of out) grouped.set(k, [...(grouped.get(k) ?? []), text]);
	return [...grouped.values()].flat();
}

/** A class body's API members: an overloaded method without its implementation signature. */
function apiMembers(members) {
	const keyOf = (member) =>
		`${ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static ? 'static ' : ''}${member.name.getText()}`;
	const count = new Map();
	for (const member of members.filter(ts.isMethodDeclaration))
		count.set(keyOf(member), (count.get(keyOf(member)) ?? 0) + 1);
	return members.filter(
		(member) => !ts.isMethodDeclaration(member) || !member.body || count.get(keyOf(member)) === 1
	);
}

/**
 * A class's constructors as callers see them: every construct signature, so an implicit or
 * inherited constructor reads as `constructor(...)` and a private one as `private constructor()`.
 */
function constructors(checker, symbol, context) {
	const signatures = checker.getSignaturesOfType(
		checker.getTypeOfSymbol(symbol),
		ts.SignatureKind.Construct
	);
	const lines = signatures.map((signature) => {
		// No caller outside the class can pass a private constructor's parameters.
		if (privateConstructor(signature)) return 'private constructor();';
		const decl = signature.declaration;
		const flags = decl && ts.isConstructorDeclaration(decl) ? ts.getCombinedModifierFlags(decl) : 0;
		const visibility = flags & ts.ModifierFlags.Protected ? 'protected ' : '';
		return `${visibility}constructor${parameterList(checker, signature, context)};`;
	});
	return [...new Set(lines)];
}

function privateConstructor(signature) {
	const decl = signature.declaration;
	return Boolean(
		decl &&
			ts.isConstructorDeclaration(decl) &&
			ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Private
	);
}

/** Constructor parameters declared as public, protected or readonly properties. */
function parameterProperties(checker, members, context) {
	const out = [];
	for (const member of members) {
		if (!ts.isConstructorDeclaration(member) || !member.body) continue;
		for (const param of member.parameters) {
			if (!ts.isParameterPropertyDeclaration(param, member) || isPrivate(param)) continue;
			const type = param.type
				? checker.getTypeFromTypeNode(param.type)
				: checker.getTypeAtLocation(param.name);
			const optional = param.questionToken ? '?' : '';
			out.push(
				`${modifiers(param)}${param.name.getText()}${optional}: ${checker.typeToString(type, context, FLAGS)};`
			);
		}
	}
	return out;
}

/** The symbol an export names, past every re-export. */
export const resolveAlias = (checker, symbol) =>
	symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

/**
 * Renders the exports of a module as blocks of lines: a header line at column 0, then members
 * indented by a tab and a closing `}`. Exports are sorted by name.
 */
export function renderExports(checker, symbols, prefix, context) {
	const blocks = [];
	const sorted = [...symbols].sort((a, b) => byCodePoint(a.name, b.name));
	for (const exported of sorted) {
		const name = `${prefix}${exported.name}`;
		const symbol = resolveAlias(checker, exported);
		// `export type { Store }` keeps a class's type and drops its value.
		const typeOnly =
			exported.flags & ts.SymbolFlags.Alias &&
			symbol.flags & ts.SymbolFlags.Value &&
			checker.getTypeOnlyAliasDeclaration(exported);
		const mark = (block) =>
			typeOnly ? block.map((line) => line.replace(/^export /, `export ${TYPE_ONLY}`)) : block;
		const declarations = symbol.declarations ?? [];
		if (declarations.some((decl) => ts.isSourceFile(decl))) {
			blocks.push([`export namespace ${name}`]);
			blocks.push(
				...renderExports(checker, checker.getExportsOfModule(symbol), `${name}.`, context)
			);
			continue;
		}
		for (const decl of declarations) {
			const block = renderDeclaration(checker, decl, name, symbol, context);
			if (block) blocks.push(mark(block));
		}
		if (declarations.some((decl) => ts.isModuleDeclaration(decl))) {
			blocks.push(mark([`export namespace ${name}`]));
			blocks.push(
				...renderExports(checker, checker.getExportsOfModule(symbol), `${name}.`, context)
			);
		}
	}
	return blocks;
}

/**
 * The properties of an anonymous object type (an object literal, a `z.infer` result), one line
 * each, or null for any other type: listing them makes an added property read as an addition
 * rather than as a changed type.
 */
function objectMembers(checker, type, at, context) {
	const properties = type.getProperties();
	if (
		!(type.flags & ts.TypeFlags.Object) ||
		!(type.objectFlags & (ts.ObjectFlags.Anonymous | ts.ObjectFlags.Mapped)) ||
		!properties.length ||
		type.getCallSignatures().length ||
		type.getConstructSignatures().length ||
		checker.getIndexInfosOfType(type).length ||
		!checker.typeToString(type, context, FLAGS | ts.TypeFormatFlags.InTypeAlias).startsWith('{')
	)
		return null;
	return properties.flatMap((property) => {
		const name = checker.symbolToString(property);
		const optional = property.flags & ts.SymbolFlags.Optional ? '?' : '';
		// `Readonly<T>`, `as const` and a `readonly` declaration all mark the property.
		const readonly =
			ts.getCheckFlags(property) & ts.CheckFlags.Readonly ||
			ts.getDeclarationModifierFlagsFromSymbol(property) & ts.ModifierFlags.Readonly
				? 'readonly '
				: '';
		const propertyType = checker.getTypeOfSymbolAtLocation(property, at);
		const signatures = propertyType.getCallSignatures();
		if (property.flags & ts.SymbolFlags.Method && signatures.length)
			return signatures.map(
				(sig) => `${name}${optional}${checker.signatureToString(sig, context, FLAGS)};`
			);
		return [
			`${readonly}${name}${optional}: ${checker.typeToString(propertyType, context, FLAGS)};`,
		];
	});
}

/** A value's type as one line, or as its properties when it is an object literal. */
function valueBlock(checker, header, type, at, context) {
	const members = objectMembers(checker, type, at, context);
	if (members) return [`${header}: {`, ...members.map((m) => `\t${m}`), '}'];
	return [`${header}: ${checker.typeToString(type, context, FLAGS)};`];
}

function declarationKeyword(node) {
	let list = node;
	while (list && !ts.isVariableDeclarationList(list)) list = list.parent;
	if (!list) return 'const';
	return list.flags & ts.NodeFlags.Const ? 'const' : list.flags & ts.NodeFlags.Let ? 'let' : 'var';
}

function renderDeclaration(checker, decl, name, symbol, context) {
	const body = (header, members, extra = []) => {
		const rendered = [...extra, ...renderMembers(checker, members, context)];
		return rendered.length
			? [`${header} {`, ...rendered.map((m) => `\t${m}`), '}']
			: [`${header} {}`];
	};
	if (ts.isInterfaceDeclaration(decl))
		return body(
			`export interface ${name}${typeParameters(checker, decl)}${heritage(checker, decl)}`,
			decl.members
		);
	if (ts.isClassDeclaration(decl)) {
		const abstract =
			ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Abstract ? 'abstract ' : '';
		return body(
			`export ${abstract}class ${name}${typeParameters(checker, decl)}${heritage(checker, decl)}`,
			apiMembers(decl.members),
			[
				...constructors(checker, symbol, context),
				...parameterProperties(checker, decl.members, context),
			]
		);
	}
	if (ts.isTypeAliasDeclaration(decl)) {
		const header = `export type ${name}${typeParameters(checker, decl)}`;
		if (ts.isTypeLiteralNode(decl.type)) return body(`${header} =`, decl.type.members);
		const type = checker.getTypeFromTypeNode(decl.type);
		const members = objectMembers(checker, type, decl, context);
		if (members) return [`${header} = {`, ...members.map((m) => `\t${m}`), '}'];
		return [
			`${header} = ${checker.typeToString(type, context, FLAGS | ts.TypeFormatFlags.InTypeAlias)};`,
		];
	}
	if (ts.isEnumDeclaration(decl)) {
		const members = decl.members.map((member) => {
			const value = checker.getConstantValue(member);
			return `\t${member.name.getText()}${value === undefined ? '' : ` = ${JSON.stringify(value)}`},`;
		});
		const flags = ts.getCombinedModifierFlags(decl);
		return [
			`export ${flags & ts.ModifierFlags.Const ? 'const ' : ''}enum ${name} {`,
			...members,
			'}',
		];
	}
	if (ts.isFunctionDeclaration(decl)) {
		// Every overload declaration renders once from the symbol; skip the rest.
		if (symbol.declarations.find((d) => ts.isFunctionDeclaration(d)) !== decl) return null;
		const type = checker.getTypeOfSymbol(symbol);
		return checker
			.getSignaturesOfType(type, ts.SignatureKind.Call)
			.map((sig) => `export function ${name}${checker.signatureToString(sig, context, FLAGS)};`);
	}
	if (ts.isVariableDeclaration(decl) || ts.isBindingElement(decl))
		return valueBlock(
			checker,
			`export ${declarationKeyword(decl)} ${name}`,
			checker.getTypeOfSymbol(symbol),
			decl,
			context
		);
	// `export default <expression>`.
	if (ts.isExportAssignment(decl))
		return valueBlock(
			checker,
			`export const ${name}`,
			checker.getTypeAtLocation(decl.expression),
			decl,
			context
		);
	// Rendered after the symbol's other declarations, with its exports (renderExports).
	if (ts.isModuleDeclaration(decl)) return null;
	// Anything else would print without a type and hide every change to it.
	fail(`unhandled declaration kind ${ts.SyntaxKind[decl.kind]} for export ${name}`);
}

const NAMED =
	ts.SymbolFlags.Interface | ts.SymbolFlags.Class | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Enum;

/** Identifies a declaration across programs, where its symbols are different objects. */
export const declarationKey = (symbol) => {
	const decl = symbol.declarations?.[0];
	return decl ? `${decl.getSourceFile().fileName}:${decl.pos}` : `?${symbol.name}`;
};

/**
 * The types, classes and enums the exports' signatures reach that the package declares and does
 * not export ("forgotten exports"): a caller still builds, implements or extends them, so a change
 * to one is a change to the API even though it is printed by name.
 *
 * `roots` are the exports' symbols; `exported` the declaration keys of everything any entry point
 * exports; `isOwn(fileName)` says whether a file is the package's source.
 */
export function forgottenSymbols(checker, roots, exported, isOwn) {
	const found = new Map();
	const queue = [...roots];
	const seen = new Set();
	const named = (candidate) => {
		if (!candidate) return;
		const symbol = resolveAlias(checker, candidate);
		const key = declarationKey(symbol);
		if (!(symbol.flags & NAMED) || exported.has(key) || found.has(key)) return;
		const decls = symbol.declarations ?? [];
		if (!decls.length || !decls.every((decl) => isOwn(decl.getSourceFile().fileName))) return;
		found.set(key, symbol);
		queue.push(symbol);
	};
	const visitSignature = (signature) => {
		for (const param of signature.typeParameters ?? []) visitType(param.getConstraint?.());
		for (const param of signature.parameters) visitType(checker.getTypeOfSymbol(param));
		visitType(checker.getReturnTypeOfSignature(signature));
	};
	const visitType = (type) => {
		if (!type || seen.has(type)) return;
		seen.add(type);
		if (type.aliasSymbol) {
			named(type.aliasSymbol);
			for (const arg of type.aliasTypeArguments ?? []) visitType(arg);
			return;
		}
		if (type.flags & ts.TypeFlags.UnionOrIntersection) {
			for (const part of type.types) visitType(part);
			return;
		}
		if (type.flags & ts.TypeFlags.IndexedAccess) {
			visitType(type.objectType);
			visitType(type.indexType);
			return;
		}
		if (type.flags & ts.TypeFlags.Index) return visitType(type.type);
		if (type.flags & ts.TypeFlags.TypeParameter) return visitType(type.getConstraint?.());
		if (!(type.flags & ts.TypeFlags.Object)) return;
		if (type.objectFlags & ts.ObjectFlags.Reference) {
			for (const arg of checker.getTypeArguments(type)) visitType(arg);
			named(type.target?.symbol);
			if (!(type.target?.symbol?.flags & ts.SymbolFlags.TypeLiteral)) return;
		}
		if (type.objectFlags & ts.ObjectFlags.ClassOrInterface) return named(type.symbol);
		if (type.symbol && type.symbol.flags & NAMED) return named(type.symbol);
		// An anonymous type: what its members reach is part of the export.
		for (const property of type.getProperties()) visitType(checker.getTypeOfSymbol(property));
		for (const signature of type.getCallSignatures()) visitSignature(signature);
		for (const signature of type.getConstructSignatures()) visitSignature(signature);
		for (const info of checker.getIndexInfosOfType(type)) visitType(info.type);
	};
	// A private member's type is the package's own business, as the report leaves the member out.
	const visible = (table) =>
		[...(table?.values() ?? [])].filter(
			(member) => member.escapedName !== 'prototype' && !(member.declarations ?? []).some(isPrivate)
		);
	const visitSymbol = (symbol) => {
		if (symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class)) {
			const declared = checker.getDeclaredTypeOfSymbol(symbol);
			for (const base of checker.getBaseTypes(declared)) visitType(base);
			for (const member of visible(symbol.members)) visitType(checker.getTypeOfSymbol(member));
			// A class's static members live in its exports table.
			if (symbol.flags & ts.SymbolFlags.Class)
				for (const member of visible(symbol.exports)) visitType(checker.getTypeOfSymbol(member));
			for (const decl of symbol.declarations ?? [])
				for (const clause of decl.heritageClauses ?? [])
					for (const node of clause.types) visitType(checker.getTypeAtLocation(node));
		}
		if (symbol.flags & ts.SymbolFlags.TypeAlias) {
			const declared = checker.getDeclaredTypeOfSymbol(symbol);
			// The alias's own type names the alias; look at what it stands for.
			if (declared.aliasSymbol === symbol) {
				seen.add(declared);
				const decl = symbol.declarations.find(ts.isTypeAliasDeclaration);
				if (decl) visitStructure(checker.getTypeFromTypeNode(decl.type), declared);
			} else visitType(declared);
		}
		if (symbol.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Variable | ts.SymbolFlags.Class)) {
			const type = checker.getTypeOfSymbol(symbol);
			for (const signature of type.getCallSignatures()) visitSignature(signature);
			for (const signature of type.getConstructSignatures())
				if (!privateConstructor(signature)) visitSignature(signature);
			if (symbol.flags & ts.SymbolFlags.Variable) visitType(type);
		}
		if (symbol.exports && symbol.flags & ts.SymbolFlags.Namespace)
			for (const member of symbol.exports.values()) queue.push(resolveAlias(checker, member));
	};
	// The structure of an alias's own type, past the alias symbol it carries.
	const visitStructure = (type, declared) => {
		if (type.flags & ts.TypeFlags.UnionOrIntersection) {
			for (const part of type.types) visitType(part);
			return;
		}
		if (type.flags & ts.TypeFlags.Object && !(type.objectFlags & ts.ObjectFlags.Reference)) {
			for (const property of type.getProperties()) visitType(checker.getTypeOfSymbol(property));
			for (const signature of type.getCallSignatures()) visitSignature(signature);
			for (const info of checker.getIndexInfosOfType(type)) visitType(info.type);
			return;
		}
		if (type !== declared) visitType(type);
		else if (type.objectFlags & ts.ObjectFlags.Reference)
			for (const arg of checker.getTypeArguments(type)) visitType(arg);
	};
	const done = new Set();
	while (queue.length) {
		const symbol = queue.shift();
		const key = declarationKey(symbol);
		if (done.has(key)) continue;
		done.add(key);
		visitSymbol(symbol);
	}
	return [...found.values()];
}

/** Renders forgotten symbols as `declare` blocks, sorted by name. */
export function renderForgotten(checker, symbols, context) {
	const blocks = [];
	for (const symbol of [...symbols].sort((a, b) => byCodePoint(a.name, b.name)))
		for (const decl of symbol.declarations ?? []) {
			if (ts.isModuleDeclaration(decl)) continue;
			const block = renderDeclaration(checker, decl, symbol.name, symbol, context);
			if (block) blocks.push([block[0].replace(/^export /, 'declare '), ...block.slice(1)]);
		}
	return blocks;
}
