// Classify only the user's words. Preset text describes a style, never the scope of an edit.
export type VfxIntent = "create" | "patch" | "redesign" | "refine" | "remake" | "retime";

export function resolveVfxIntent(options: {
	instruction: string;
	hasScene: boolean;
	hasHistory: boolean;
	hasAnnotations?: boolean;
	adaptExisting?: boolean;
	newConversation?: boolean;
}): VfxIntent {
	if (!options.hasScene || options.newConversation) return "create";
	if (options.adaptExisting) return "retime";
	if (!options.hasHistory && !options.hasAnnotations) return "create";

	const request = options.instruction.toLowerCase().trim();
	if (!request && !options.hasAnnotations) return "remake";
	const positive = request.replace(
		/(?:不要|不用|无需|不必|别|禁止|不想|don't\s+|do not\s+)(?:把|将)?(?:全片|全部|整体|整条|整个|完全|视频|都|再|从头|彻底|重新|\s){0,8}(?:重做|重新制作|制作|做|设计|推倒重来|重来|换一版|再来一版|remake|redo|rebuild)(?:全片|整条视频|整个视频)?/g,
		"",
	);
	const whole =
		/全片|整[条部](?:视频|片子|片)?|整个(?:视频|片子|作品)|从头到尾|所有场景|全都|全部|\b(?:whole|entire) (?:video|film|thing)\b/.test(
			positive,
		);
	const local =
		options.hasAnnotations ||
		/这[段里处块]|这个(?:画面|动画|镜头|转场|地方|图标|场景|特效|部分|片段)|该段|局部|片头|片尾|开[场头]|结尾|前\s*\d+|\d+\s*(?:秒|分|:|：|s\b)|第.{1,5}(?:段|幕|个|章|镜)|\b(?:intro|outro|this (?:shot|section|scene)|opening)\b/.test(
			positive,
		);
	const rebuild =
		/重[做制]|重新(?:做|设计|制作|包装|生成|来|拍|构思|编排)|从[零头新](?:开始|做|来|设计|制作)|推[倒翻]重来|重来|另做一版|换一版|再[做来]一版|重新做一遍|\b(?:remake|redo|rebuild|start over|from scratch|redesign|regenerate)\b/.test(
			positive,
		);
	const broad =
		whole ||
		/整体|全面|全局|通篇|这[个条部]视频|太单调|太重复|像\s*ppt|像幻灯片|丰富一[些点]|换[个种]?风格|太差|太丑|\boverall\b/.test(
			positive,
		);
	const specificChange =
		/改[成为]|换[成为]|调[大小亮暗]|颜色|字号|字体|错别字|挪|往[上下左右]|对齐|删掉|去掉|移除|缩小|放大|\b(?:colou?r|font|typo|remove)\b/.test(
			positive,
		);
	if (local && (!whole || /只(?:改|重|需要|做|调整)|其[它他](?:部分)?不变/.test(positive))) {
		return rebuild ||
			/重构|换[个种](?!颜色|字体)|太丑|太差|太单调|强化|重新|丰富|动画.*改成|场景.*改成/.test(
				positive,
			)
			? "redesign"
			: "patch";
	}
	if (rebuild) return "remake";
	if (broad && !(specificChange && /只|仅|别动|其[它他]不变/.test(positive))) return "refine";
	return "patch";
}

export function extractVfxFeedback(message: {
	role: string;
	content: string;
	instruction?: string;
}): string {
	if (message.role !== "user") return "";
	const content = message.content.trim();
	// Old sessions may contain the full automatically assembled brief.
	const extra = content.split("【本条视频额外具体要求】");
	const instruction =
		message.instruction ??
		(extra.length > 1
			? extra.at(-1)
			: /^(?:【全局公共规则|【当前风格|请按照「.+」风格对这条视频进行实时特效包装|请直接对这条视频进行特效包装。?$|原剪辑母带（input\/)/.test(
						content,
					)
				? ""
				: content);
	return instruction?.trim() ?? "";
}
