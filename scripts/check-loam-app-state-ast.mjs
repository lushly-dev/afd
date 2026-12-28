/**
 * AST analyzer for changeable module-level state in shipped Loam apps (#6110).
 *
 * Uses pure expression helpers from `scripts/check-loam-app-state-helpers.mjs` and is driven by
 * discovery, allowlist reconciliation, and CLI in `scripts/check-loam-app-state.mjs`.
 */
import ts from '@typescript/typescript6';
import {
	collectBindingNames,
	collectMutatedParams,
	GLOBAL_OBJECTS,
	hasModifier,
	iifeBodyOf,
	iifeHasMutableState,
	isAssignmentOp,
	isEmptyMutableCollectionInit,
	isEmptyMutableLiteral,
	isMutableCollectionInit,
	isPrimitiveType,
	isPureCallExpr,
	isReadonlyCollectionType,
	isStatelessNewExpr,
	lineOf,
	MUTATING_METHODS,
	methodNameOf,
	OBJECT_MUTATORS,
	objectMutatesThis,
	REFLECT_MUTATORS,
	rootAccess,
	unwrapExpr,
	VALID_KINDS,
} from './check-loam-app-state-helpers.mjs';

export { VALID_KINDS };

/**
 * Analyzes one TypeScript or JavaScript source file for changeable module-level state.
 * Accepts an optional pre-parsed `ts.SourceFile` to avoid duplicate parsing.
 */
export function analyzeModuleState(filePath, text, existingSourceFile = undefined) {
	const sf =
		existingSourceFile ?? ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false);
	const findings = [];
	const seen = new Set();
	const addFinding = (name, kind, line, detail) => {
		const key = `${name}::${kind}`;
		if (seen.has(key)) return;
		seen.add(key);
		findings.push({ name, kind, line, detail });
	};

	const topConsts = new Map();
	const importedBindings = new Map();
	const emptyMutableConsts = new Map();
	const mutableCollectionConsts = new Map();
	const localNamedExports = new Set();
	const defaultExportIdent = [];
	const topAllNames = new Set();
	const staticFields = new Map();
	const pureLocalHelpers = new Set();
	const helperMutatedParams = new Map();

	// Identify same-file pure helpers (explicit primitive or ReadonlySet/Map return) and mutating helpers.
	for (const stmt of sf.statements) {
		if (ts.isFunctionDeclaration(stmt) && stmt.name) {
			const name = stmt.name.text;
			if (isPrimitiveType(stmt.type) || isReadonlyCollectionType(stmt.type)) {
				pureLocalHelpers.add(name);
			}
			const mutated = collectMutatedParams(stmt);
			if (mutated.size > 0) helperMutatedParams.set(name, mutated);
		} else if (ts.isVariableStatement(stmt)) {
			for (const decl of stmt.declarationList.declarations) {
				if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
				const fn = unwrapExpr(decl.initializer);
				if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
					if (isPrimitiveType(fn.type) || isReadonlyCollectionType(fn.type)) {
						pureLocalHelpers.add(decl.name.text);
					}
					const mutated = collectMutatedParams(fn);
					if (mutated.size > 0) helperMutatedParams.set(decl.name.text, mutated);
				}
			}
		}
	}

	function registerClassNode(clsNode, fallbackName) {
		const className = clsNode.name?.text ?? fallbackName;
		if (clsNode.name) topAllNames.add(className);
		const fields = new Map();
		for (const member of clsNode.members) {
			if (ts.isPropertyDeclaration(member) && hasModifier(member, ts.SyntaxKind.StaticKeyword)) {
				const propName =
					ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)
						? member.name.text
						: member.name.getText(sf);
				const line = lineOf(sf, member);
				fields.set(propName, { line });
				if (isMutableCollectionInit(member.initializer) && !isReadonlyCollectionType(member.type)) {
					addFinding(
						`${className}.${propName}`,
						'mutable-static',
						line,
						'mutable static collection on module-level class'
					);
				}
			}
		}
		if (fields.size > 0) staticFields.set(className, fields);
	}

	function checkTopVarDecl(decl, isConst, isExported, declFlags) {
		const names = [];
		collectBindingNames(decl.name, names);
		for (const id of names) topAllNames.add(id.text);
		if (!isConst) {
			for (const id of names) {
				addFinding(
					id.text,
					'mutable-binding',
					lineOf(sf, id),
					`module-level \`${declFlags & ts.NodeFlags.Let ? 'let' : 'var'}\` binding`
				);
			}
			return;
		}
		for (const id of names) topConsts.set(id.text, { line: lineOf(sf, id) });
		const iifeBody = iifeBodyOf(decl.initializer);
		if (iifeBody) {
			if (iifeHasMutableState(iifeBody)) {
				for (const id of names) {
					addFinding(
						id.text,
						'mutable-binding',
						lineOf(sf, id),
						'module-level IIFE holds mutable closure state'
					);
				}
			} else if (!isPrimitiveType(decl.type) && !isReadonlyCollectionType(decl.type)) {
				for (const id of names) {
					addFinding(
						id.text,
						'stateful-init',
						lineOf(sf, id),
						'module-level IIFE may return or retain mutable state across projects'
					);
				}
			}
			return;
		}
		if (!decl.initializer) return;
		const expr = unwrapExpr(decl.initializer);
		if (ts.isObjectLiteralExpression(expr) && objectMutatesThis(expr)) {
			for (const id of names) {
				addFinding(
					id.text,
					'mutated-const',
					lineOf(sf, id),
					`module-level object \`${id.text}\` mutates \`this\``
				);
			}
		}
		if (ts.isIdentifier(decl.name)) {
			const name = decl.name.text;
			const line = lineOf(sf, decl.name);
			if (isMutableCollectionInit(decl.initializer) && !isReadonlyCollectionType(decl.type)) {
				mutableCollectionConsts.set(name, { line });
				if (isExported) {
					addFinding(
						name,
						'exported-mutable-collection',
						line,
						'exported module-level mutable collection (not typed ReadonlyMap/ReadonlySet)'
					);
				} else if (isEmptyMutableCollectionInit(decl.initializer)) {
					emptyMutableConsts.set(name, { line });
				}
				return;
			}
			if (isEmptyMutableLiteral(decl.initializer, decl.type)) {
				emptyMutableConsts.set(name, { line });
				return;
			}
		}
		const awaited = ts.isAwaitExpression(expr) ? unwrapExpr(expr.expression) : expr;
		if (
			ts.isNewExpression(awaited) &&
			!isMutableCollectionInit(awaited) &&
			!isStatelessNewExpr(awaited)
		) {
			for (const id of names) {
				addFinding(
					id.text,
					'stateful-init',
					lineOf(sf, id),
					'module-level `new` instance may hold mutable state across projects'
				);
			}
			return;
		}
		if (
			ts.isCallExpression(awaited) &&
			!isPrimitiveType(decl.type) &&
			!isReadonlyCollectionType(decl.type) &&
			!isPureCallExpr(awaited, pureLocalHelpers)
		) {
			for (const id of names) {
				addFinding(
					id.text,
					'stateful-init',
					lineOf(sf, id),
					'module-level factory call may hold mutable closure or instance state across projects'
				);
			}
		}
	}

	function registerTopLevel(stmt) {
		if (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly) {
			const clause = stmt.importClause;
			if (clause?.name) {
				importedBindings.set(clause.name.text, { line: lineOf(sf, clause.name) });
				topAllNames.add(clause.name.text);
			}
			if (clause?.namedBindings) {
				if (ts.isNamespaceImport(clause.namedBindings)) {
					const name = clause.namedBindings.name.text;
					importedBindings.set(name, { line: lineOf(sf, clause.namedBindings.name) });
					topAllNames.add(name);
				} else if (ts.isNamedImports(clause.namedBindings)) {
					for (const spec of clause.namedBindings.elements) {
						if (!spec.isTypeOnly) {
							importedBindings.set(spec.name.text, { line: lineOf(sf, spec.name) });
							topAllNames.add(spec.name.text);
						}
					}
				}
			}
			return;
		}
		if (ts.isVariableStatement(stmt)) {
			const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
			const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
			for (const decl of stmt.declarationList.declarations) {
				checkTopVarDecl(decl, isConst, isExported, stmt.declarationList.flags);
			}
			return;
		}
		if (ts.isExpressionStatement(stmt)) {
			const iifeBody = iifeBodyOf(stmt.expression);
			if (iifeBody && iifeHasMutableState(iifeBody)) {
				addFinding(
					'<iife>',
					'mutable-binding',
					lineOf(sf, stmt),
					'top-level IIFE holds mutable closure state'
				);
			}
			return;
		}
		if (ts.isClassDeclaration(stmt)) {
			registerClassNode(stmt, '<default-class>');
			return;
		}
		if (ts.isFunctionDeclaration(stmt) && stmt.name) {
			const name = stmt.name.text;
			topAllNames.add(name);
			topConsts.set(name, { line: lineOf(sf, stmt.name) });
			return;
		}
		if (
			ts.isExportDeclaration(stmt) &&
			!stmt.isTypeOnly &&
			!stmt.moduleSpecifier &&
			stmt.exportClause
		) {
			if (ts.isNamedExports(stmt.exportClause)) {
				for (const spec of stmt.exportClause.elements) {
					if (spec.isTypeOnly) continue;
					localNamedExports.add((spec.propertyName ?? spec.name).text);
				}
			}
			return;
		}
		if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
			const expr = unwrapExpr(stmt.expression);
			const awaited = ts.isAwaitExpression(expr) ? unwrapExpr(expr.expression) : expr;
			const line = lineOf(sf, stmt);
			const defaultIife = iifeBodyOf(expr);
			if (ts.isIdentifier(awaited)) {
				defaultExportIdent.push(awaited.text);
			} else if (isMutableCollectionInit(awaited)) {
				addFinding(
					'default',
					'exported-mutable-collection',
					line,
					'default-exported mutable collection'
				);
			} else if (ts.isObjectLiteralExpression(awaited) && objectMutatesThis(awaited)) {
				addFinding('default', 'mutated-const', line, 'default-exported object mutates `this`');
			} else if (ts.isClassExpression(awaited)) {
				registerClassNode(awaited, '<default-class>');
			} else if (defaultIife && iifeHasMutableState(defaultIife)) {
				addFinding(
					'default',
					'mutable-binding',
					line,
					'default-exported IIFE holds mutable closure state'
				);
			} else if (defaultIife) {
				addFinding(
					'default',
					'stateful-init',
					line,
					'default-exported IIFE may return or retain mutable state'
				);
			} else if (ts.isNewExpression(awaited) && !isStatelessNewExpr(awaited)) {
				addFinding(
					'default',
					'stateful-init',
					line,
					'default-exported `new` instance may hold mutable state'
				);
			} else if (ts.isCallExpression(awaited) && !isPureCallExpr(awaited, pureLocalHelpers)) {
				addFinding(
					'default',
					'stateful-init',
					line,
					'default-exported factory call may hold mutable state'
				);
			}
			return;
		}
		if (ts.isModuleDeclaration(stmt)) {
			let body = stmt.body;
			while (body && ts.isModuleDeclaration(body)) body = body.body;
			if (body && ts.isModuleBlock(body)) {
				for (const child of body.statements) registerTopLevel(child);
			}
			return;
		}
		if (
			ts.isIfStatement(stmt) ||
			ts.isBlock(stmt) ||
			ts.isTryStatement(stmt) ||
			ts.isSwitchStatement(stmt)
		) {
			function scanTopControl(node) {
				if (
					ts.isFunctionDeclaration(node) ||
					ts.isFunctionExpression(node) ||
					ts.isArrowFunction(node) ||
					ts.isClassDeclaration(node) ||
					ts.isClassExpression(node)
				) {
					return;
				}
				if (ts.isVariableStatement(node)) {
					const flags = node.declarationList.flags;
					if (!(flags & ts.NodeFlags.Const)) {
						for (const decl of node.declarationList.declarations) {
							const names = [];
							collectBindingNames(decl.name, names);
							for (const id of names) {
								addFinding(
									id.text,
									'mutable-binding',
									lineOf(sf, id),
									`module-level \`${flags & ts.NodeFlags.Let ? 'let' : 'var'}\` binding`
								);
							}
						}
					}
					return;
				}
				ts.forEachChild(node, scanTopControl);
			}
			scanTopControl(stmt);
		}
	}

	for (const stmt of sf.statements) registerTopLevel(stmt);

	for (const local of localNamedExports) {
		const info = mutableCollectionConsts.get(local);
		if (info) {
			addFinding(
				local,
				'exported-mutable-collection',
				info.line,
				'exported module-level mutable collection (not typed ReadonlyMap/ReadonlySet)'
			);
		}
	}
	for (const local of defaultExportIdent) {
		const info = mutableCollectionConsts.get(local);
		if (info) {
			addFinding(
				local,
				'exported-mutable-collection',
				info.line,
				'default-exported module-level mutable collection'
			);
		}
	}

	// Lexical scope stack for accurate shadowing and alias tracking.
	const scopes = [];
	const pushScope = (staticClass = undefined) => {
		const inheritedStatic =
			staticClass !== undefined
				? staticClass
				: scopes.length > 0
					? scopes[scopes.length - 1].staticClass
					: null;
		scopes.push({ locals: new Set(), aliases: new Map(), staticClass: inheritedStatic });
	};
	const popScope = () => scopes.pop();
	const currentScope = () => scopes[scopes.length - 1];

	function isShadowed(name) {
		for (let i = scopes.length - 1; i >= 0; i--) {
			if (scopes[i].locals.has(name)) return true;
		}
		return false;
	}

	function resolveModuleBinding(name) {
		for (let i = scopes.length - 1; i >= 0; i--) {
			const frame = scopes[i];
			if (frame.aliases.has(name)) return frame.aliases.get(name);
			if (frame.locals.has(name)) return null;
		}
		if (topConsts.has(name)) return { source: 'const', name };
		if (importedBindings.has(name)) return { source: 'import', name };
		return null;
	}

	function resolveAliasSource(initializer) {
		if (!initializer) return null;
		const { root } = rootAccess(initializer);
		if (root && ts.isIdentifier(root)) return resolveModuleBinding(root.text);
		return null;
	}

	function declareLocal(idName, initializer) {
		if (scopes.length === 0) return;
		const frame = currentScope();
		const aliasTarget = resolveAliasSource(initializer);
		frame.locals.add(idName);
		if (aliasTarget) frame.aliases.set(idName, aliasTarget);
	}

	function declareFromStatement(stmt) {
		if (ts.isVariableStatement(stmt)) {
			for (const decl of stmt.declarationList.declarations) {
				const aliasTarget = resolveAliasSource(decl.initializer);
				const names = [];
				collectBindingNames(decl.name, names);
				for (const id of names) {
					const frame = currentScope();
					frame.locals.add(id.text);
					if (aliasTarget) frame.aliases.set(id.text, aliasTarget);
				}
			}
		} else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
			declareLocal(stmt.name.text, undefined);
		} else if (ts.isClassDeclaration(stmt) && stmt.name) {
			declareLocal(stmt.name.text, undefined);
		}
	}

	function recordTargetMutation(expr, mutationNode, requireMember) {
		const { root, hasMember, firstProp } = rootAccess(expr);
		if (requireMember && !hasMember) return;
		if (!root) return;
		if (ts.isIdentifier(root)) {
			const resolved = resolveModuleBinding(root.text);
			if (resolved) {
				if (resolved.source === 'const') {
					const info = topConsts.get(resolved.name);
					addFinding(
						resolved.name,
						'mutated-const',
						info.line,
						`module-level \`const ${resolved.name}\` is mutated at line ${lineOf(sf, mutationNode)}`
					);
				} else {
					addFinding(
						resolved.name,
						'mutated-const',
						lineOf(sf, mutationNode),
						`imported module binding \`${resolved.name}\` is mutated`
					);
				}
				return;
			}
			if (GLOBAL_OBJECTS.has(root.text) && !isShadowed(root.text) && !topAllNames.has(root.text)) {
				addFinding(
					`${root.text}${firstProp ? `.${firstProp}` : ''}`,
					'global-write',
					lineOf(sf, mutationNode),
					`mutates \`${root.text}\` global object`
				);
				return;
			}
			if (
				hasMember &&
				firstProp &&
				staticFields.has(root.text) &&
				!isShadowed(root.text) &&
				staticFields.get(root.text).has(firstProp)
			) {
				const info = staticFields.get(root.text).get(firstProp);
				addFinding(
					`${root.text}.${firstProp}`,
					'mutable-static',
					info.line,
					`static field \`${root.text}.${firstProp}\` is mutated at line ${lineOf(sf, mutationNode)}`
				);
			}
		} else if (root.kind === ts.SyntaxKind.ThisKeyword && hasMember && firstProp) {
			const cls = scopes.length > 0 ? currentScope().staticClass : null;
			if (cls && staticFields.get(cls)?.has(firstProp)) {
				const info = staticFields.get(cls).get(firstProp);
				addFinding(
					`${cls}.${firstProp}`,
					'mutable-static',
					info.line,
					`static field \`${cls}.${firstProp}\` is mutated via \`this\` at line ${lineOf(sf, mutationNode)}`
				);
			}
		}
	}

	function recordDestructuringTarget(target, mutationNode) {
		const expr = unwrapExpr(target);
		if (ts.isArrayLiteralExpression(expr)) {
			for (const el of expr.elements) recordDestructuringTarget(el, mutationNode);
		} else if (ts.isObjectLiteralExpression(expr)) {
			for (const prop of expr.properties) {
				if (ts.isPropertyAssignment(prop))
					recordDestructuringTarget(prop.initializer, mutationNode);
				else if (ts.isSpreadAssignment(prop))
					recordDestructuringTarget(prop.expression, mutationNode);
			}
		} else if (ts.isSpreadElement(expr)) {
			recordDestructuringTarget(expr.expression, mutationNode);
		} else if (
			ts.isBinaryExpression(expr) &&
			expr.operatorToken.kind === ts.SyntaxKind.EqualsToken
		) {
			recordDestructuringTarget(expr.left, mutationNode);
		} else {
			recordTargetMutation(expr, mutationNode, true);
		}
	}

	function visit(node) {
		if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
			const clsName = node.name?.text ?? '<default-class>';
			pushScope(null);
			for (const member of node.members) {
				if (ts.isClassStaticBlockDeclaration(member)) {
					pushScope(clsName);
					visitBlockStatements(member.body.statements);
					popScope();
				} else if (
					(ts.isMethodDeclaration(member) ||
						ts.isGetAccessorDeclaration(member) ||
						ts.isSetAccessorDeclaration(member)) &&
					hasModifier(member, ts.SyntaxKind.StaticKeyword)
				) {
					visitFunctionLike(member, clsName);
				} else if (
					ts.isPropertyDeclaration(member) &&
					hasModifier(member, ts.SyntaxKind.StaticKeyword)
				) {
					pushScope(clsName);
					if (member.initializer) visit(member.initializer);
					popScope();
				} else if (
					ts.isMethodDeclaration(member) ||
					ts.isConstructorDeclaration(member) ||
					ts.isGetAccessorDeclaration(member) ||
					ts.isSetAccessorDeclaration(member)
				) {
					visitFunctionLike(member, null);
				} else {
					visit(member);
				}
			}
			popScope();
			return;
		}
		if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) {
			visitFunctionLike(node, null);
			return;
		}
		if (ts.isArrowFunction(node)) {
			visitFunctionLike(node, undefined);
			return;
		}
		if (ts.isBlock(node)) {
			pushScope();
			visitBlockStatements(node.statements);
			popScope();
			return;
		}
		if (ts.isCaseBlock(node)) {
			pushScope();
			for (const clause of node.clauses) {
				for (const stmt of clause.statements) declareFromStatement(stmt);
			}
			for (const clause of node.clauses) {
				if (ts.isCaseClause(clause)) visit(clause.expression);
				for (const stmt of clause.statements) visit(stmt);
			}
			popScope();
			return;
		}
		if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
			pushScope();
			const iterAlias = ts.isForOfStatement(node) ? resolveAliasSource(node.expression) : null;
			if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
				for (const decl of node.initializer.declarations) {
					const aliasTarget = iterAlias ?? resolveAliasSource(decl.initializer);
					const names = [];
					collectBindingNames(decl.name, names);
					for (const id of names) {
						currentScope().locals.add(id.text);
						if (aliasTarget) currentScope().aliases.set(id.text, aliasTarget);
					}
				}
			}
			ts.forEachChild(node, visit);
			popScope();
			return;
		}
		if (ts.isCatchClause(node)) {
			pushScope();
			if (node.variableDeclaration) {
				const names = [];
				collectBindingNames(node.variableDeclaration.name, names);
				for (const id of names) declareLocal(id.text, undefined);
			}
			ts.forEachChild(node, visit);
			popScope();
			return;
		}

		if (ts.isBinaryExpression(node) && isAssignmentOp(node.operatorToken.kind)) {
			recordDestructuringTarget(node.left, node);
		} else if (
			(ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
			(node.operator === ts.SyntaxKind.PlusPlusToken ||
				node.operator === ts.SyntaxKind.MinusMinusToken)
		) {
			recordTargetMutation(node.operand, node, true);
		} else if (ts.isDeleteExpression(node)) {
			recordTargetMutation(node.expression, node, true);
		} else if (ts.isCallExpression(node)) {
			const callee = unwrapExpr(node.expression);
			const method = methodNameOf(callee);
			if (method) {
				const receiver = unwrapExpr(callee.expression);
				if (MUTATING_METHODS.has(method)) recordTargetMutation(receiver, node, false);
				if (
					ts.isIdentifier(receiver) &&
					!isShadowed(receiver.text) &&
					((receiver.text === 'Object' && OBJECT_MUTATORS.has(method)) ||
						(receiver.text === 'Reflect' && REFLECT_MUTATORS.has(method))) &&
					node.arguments.length > 0
				) {
					recordTargetMutation(node.arguments[0], node, false);
				}
			} else if (ts.isIdentifier(callee) && !isShadowed(callee.text)) {
				const mutatedIdx = helperMutatedParams.get(callee.text);
				if (mutatedIdx) {
					for (const idx of mutatedIdx) {
						const arg = node.arguments[idx];
						if (arg) recordTargetMutation(arg, node, false);
					}
				}
			}
		}
		ts.forEachChild(node, visit);
	}

	function visitBlockStatements(statements) {
		for (const stmt of statements) declareFromStatement(stmt);
		for (const stmt of statements) visit(stmt);
	}

	function visitFunctionLike(fn, staticClass) {
		pushScope(staticClass);
		if (fn.name && ts.isIdentifier(fn.name) && ts.isFunctionExpression(fn)) {
			declareLocal(fn.name.text, undefined);
		}
		for (const param of fn.parameters ?? []) {
			const names = [];
			collectBindingNames(param.name, names);
			for (const id of names) declareLocal(id.text, undefined);
			if (param.initializer) visit(param.initializer);
		}
		if (fn.body) {
			if (ts.isBlock(fn.body)) visitBlockStatements(fn.body.statements);
			else visit(fn.body);
		}
		popScope();
	}

	for (const stmt of sf.statements) visit(stmt);

	for (const [name, info] of emptyMutableConsts) {
		if (!seen.has(`${name}::mutated-const`) && !seen.has(`${name}::exported-mutable-collection`)) {
			addFinding(
				name,
				'mutated-const',
				info.line,
				`empty module-level mutable container \`const ${name}\` (not typed Readonly or \`as const\`)`
			);
		}
	}

	return findings.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
}
