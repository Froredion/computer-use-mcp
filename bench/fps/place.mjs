/* eslint-disable no-plusplus, no-bitwise -- builds XML referents and ARGB colours */
// Builds the first-person benchmark's Roblox place (.rbxlx) from code, so the bench owns every
// detail of it: Voxel lighting (so Studio has no lighting migration dialog to show), a flat baseplate, the player locked in first person and unable to walk, three red
// targets at fixed spots around them, and a LocalScript that reports what the game sees.
//
// The script prints lines starting with "CUBENCH " to Studio's Output, which Studio also writes to
// its log file (~/Library/Logs/Roblox on macOS); log.mjs reads them back. What it reports:
//   (state also has mouse=x,y: UserInputService:GetMouseLocation, viewport units)
//   ready vp=WxH                     the play test is running, with the viewport size in points
//   state yaw pitch dx dy n vp T1..  camera yaw/pitch (degrees), mouse deltas received since the start
//                                    (sum of InputObject.Delta) and how many move events, and each target's
//                                    viewport position (x,y,onScreen,hit). Printed when anything changes,
//                                    at most 20 times a second, and on "click".
//   click n hit                      a left-button press, and the target under the crosshair (or none)
import {writeFileSync} from 'node:fs';

/** Targets relative to the spawn, which faces -Z. Camera eye is about (0, 4.5, 0). */
export const targets = [
	{name: 'T1', pos: [-18, 6, -40], size: 3},
	{name: 'T2', pos: [14, 13, -45], size: 3},
	{name: 'T3', pos: [40, 5, -12], size: 3},
];

const luau = String.raw`
local Players = game:GetService("Players")
local UIS = game:GetService("UserInputService")
local RunService = game:GetService("RunService")
local player = Players.LocalPlayer
local cam = workspace.CurrentCamera
local folder = workspace:WaitForChild("Targets")

local function out(s) print("CUBENCH " .. s) end

local sumX, sumY, moves, clicks = 0, 0, 0, 0
UIS.InputChanged:Connect(function(io)
	if io.UserInputType == Enum.UserInputType.MouseMovement then
		sumX += io.Delta.X
		sumY += io.Delta.Y
		moves += 1
	end
end)

local function centerHit()
	local vp = cam.ViewportSize
	local ray = cam:ViewportPointToRay(vp.X / 2, vp.Y / 2)
	local params = RaycastParams.new()
	params.FilterType = Enum.RaycastFilterType.Exclude
	params.FilterDescendantsInstances = {player.Character}
	local r = workspace:Raycast(ray.Origin, ray.Direction * 1000, params)
	return r and r.Instance
end

local function state()
	local _, yaw, _ = cam.CFrame:ToEulerAnglesYXZ()
	local pitch = math.asin(cam.CFrame.LookVector.Y)
	local vp = cam.ViewportSize
	local m = UIS:GetMouseLocation()
	local parts = {string.format("state yaw=%.3f pitch=%.3f dx=%d dy=%d n=%d vp=%dx%d mouse=%d,%d lock=%d",
		math.deg(yaw), math.deg(pitch), sumX, sumY, moves, vp.X, vp.Y, m.X, m.Y, UIS.MouseBehavior.Value)}
	local list = folder:GetChildren()
	table.sort(list, function(a, b) return a.Name < b.Name end)
	for _, t in list do
		local p, on = cam:WorldToViewportPoint(t.Position)
		table.insert(parts, string.format("%s=%.1f,%.1f,%d,%d", t.Name, p.X, p.Y, on and 1 or 0, t:GetAttribute("Hit") and 1 or 0))
	end
	return table.concat(parts, " ")
end

UIS.InputBegan:Connect(function(io)
	if io.UserInputType ~= Enum.UserInputType.MouseButton1 then return end
	clicks += 1
	local hit = centerHit()
	local name = "none"
	if hit and hit.Parent == folder then
		name = hit.Name
		if not hit:GetAttribute("Hit") then
			hit:SetAttribute("Hit", true)
			hit.Color = Color3.fromRGB(40, 200, 60)
		end
	end
	out(string.format("click n=%d hit=%s", clicks, name))
	out(state())
end)

player.CharacterAdded:Wait()
task.wait(0.5)
out(string.format("ready vp=%dx%d", cam.ViewportSize.X, cam.ViewportSize.Y))
local last, lastAt = "", 0
RunService.RenderStepped:Connect(function()
	local now = os.clock()
	if now - lastAt < 0.05 then return end
	local s = state()
	if s ~= last then
		last, lastAt = s, now
		out(s)
	end
end)
`;

const esc = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
let ref = 0;
const cframe = (name, [x, y, z]) => `<CoordinateFrame name="${name}"><X>${x}</X><Y>${y}</Y><Z>${z}</Z><R00>1</R00><R01>0</R01><R02>0</R02><R10>0</R10><R11>1</R11><R12>0</R12><R20>0</R20><R21>0</R21><R22>1</R22></CoordinateFrame>`;
const vec = (name, [x, y, z]) => `<Vector3 name="${name}"><X>${x}</X><Y>${y}</Y><Z>${z}</Z></Vector3>`;
const argb = (r, g, b) => (((0xFF << 24) >>> 0) + (r << 16) + (g << 8) + b) >>> 0;

function part(cls, name, pos, size, color, extra = '') {
	return `<Item class="${cls}" referent="RBX${ref++}"><Properties>
<string name="Name">${name}</string>
<bool name="Anchored">true</bool>
${cframe('CFrame', pos)}
${vec('size', size)}
<Color3uint8 name="Color3uint8">${color}</Color3uint8>
<token name="Material">256</token>
${extra}</Properties></Item>`;
}

export function placeXml() {
	ref = 0;
	const targetItems = targets.map((t) => part('Part', t.name, t.pos, [t.size, t.size, 0.6], argb(220, 30, 30))).join('\n');
	return `<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd" version="4">
<Item class="Workspace" referent="RBX${ref++}"><Properties><string name="Name">Workspace</string></Properties>
${part('Part', 'Baseplate', [0, -8, 0], [512, 16, 512], argb(120, 120, 120))}
${part('SpawnLocation', 'SpawnLocation', [0, 0.5, 0], [6, 1, 6], argb(90, 90, 90), '<bool name="Neutral">true</bool><int name="Duration">0</int>')}
<Item class="Folder" referent="RBX${ref++}"><Properties><string name="Name">Targets</string></Properties>
${targetItems}
</Item>
</Item>
<Item class="Lighting" referent="RBX${ref++}"><Properties>
<string name="Name">Lighting</string>
<token name="Technology">1</token>
</Properties></Item>
<Item class="StarterPlayer" referent="RBX${ref++}"><Properties>
<string name="Name">StarterPlayer</string>
<token name="CameraMode">1</token>
<float name="CharacterWalkSpeed">0</float>
<float name="CharacterJumpPower">0</float>
<bool name="CharacterUseJumpPower">true</bool>
</Properties>
<Item class="StarterPlayerScripts" referent="RBX${ref++}"><Properties><string name="Name">StarterPlayerScripts</string></Properties>
<Item class="LocalScript" referent="RBX${ref++}"><Properties><string name="Name">Bench</string><ProtectedString name="Source">${esc(luau)}</ProtectedString></Properties></Item>
</Item>
</Item>
</roblox>
`;
}

export function writePlace(path) {
	writeFileSync(path, placeXml());
	return path;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	console.log(writePlace(process.argv[2] ?? 'fps-bench.rbxlx'));
}
