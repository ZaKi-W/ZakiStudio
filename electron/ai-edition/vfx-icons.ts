import {
	Boxes,
	Clock,
	Combine,
	Database,
	GitBranch,
	Layers,
	Network,
	Route,
	Split,
	Users,
	Workflow,
} from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Bundle just the selected icons with the app. Projects run offline without node_modules.
const icons = {
	boxes: Boxes,
	clock: Clock,
	combine: Combine,
	database: Database,
	"git-branch": GitBranch,
	layers: Layers,
	network: Network,
	route: Route,
	split: Split,
	users: Users,
	workflow: Workflow,
};

export const iconSvgs = Object.fromEntries(
	Object.entries(icons).map(([name, icon]) => [
		name,
		renderToStaticMarkup(createElement(icon)).replace(/ class="[^"]*"/, ""),
	]),
);
