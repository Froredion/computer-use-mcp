// A first-person simulation place for Roblox Studio, built from code: a village with houses, trees,
// lamps, a red car and wooden crates (decoys), cardboard packages to collect, a drop-off counter,
// and R15 characters. Every object the detector should know carries a CollectionService tag
// ("person", "package", "counter"), so the place can label its own training images.
//
// Two modes:
// - label: no player control. A scripted camera visits random views and prints, for every tagged
//   object, its on-screen box, how much of it is unblocked and how far it is. label.mjs captures the
//   screen at each view and turns that into a training set.
// - play: the player walks in first person. Packages have a "Pick up" prompt (E), the counter a
//   "Drop off" prompt. The game prints what happens (lines "CUBENCH ..."): state (camera, mouse,
//   position, packages carried and delivered) and pickup / deliver events. NPCs wander.
import {writeFileSync} from 'node:fs';

const world = String.raw`
local CS = game:GetService("CollectionService")
local Players = game:GetService("Players")
local MODE, SEED = "__MODE__", __SEED__
local rng = Random.new(SEED)
local folder = Instance.new("Folder"); folder.Name = "World"; folder.Parent = workspace
local function part(props, shape)
	local p = Instance.new("Part")
	p.Anchored = true
	p.TopSurface = Enum.SurfaceType.Smooth; p.BottomSurface = Enum.SurfaceType.Smooth
	if shape then p.Shape = shape end
	local parent = props.Parent or folder
	props.Parent = nil
	for k, v in props do p[k] = v end
	p.Parent = parent
	return p
end
local function out(s) print("CUBENCH " .. s) end

-- ground, roads
part({Size = Vector3.new(600, 2, 600), Position = Vector3.new(0, -1, 0), Color = Color3.fromRGB(86, 140, 60), Material = Enum.Material.Grass})
part({Size = Vector3.new(16, 2.05, 400), Position = Vector3.new(0, -0.98, 0), Color = Color3.fromRGB(90, 90, 95), Material = Enum.Material.Asphalt})
part({Size = Vector3.new(400, 2.05, 16), Position = Vector3.new(0, -0.98, 30), Color = Color3.fromRGB(90, 90, 95), Material = Enum.Material.Asphalt})

-- houses (blocked areas are remembered so objects aren't placed inside them)
local blocked = {}
local function house(x, z, w, d, h, wall, roof, mat)
	table.insert(blocked, {x, z, w / 2 + 3, d / 2 + 3})
	local m = Instance.new("Model"); m.Name = "House"; m.Parent = folder
	part({Parent = m, Size = Vector3.new(w, h, d), Position = Vector3.new(x, h / 2, z), Color = wall, Material = mat or Enum.Material.SmoothPlastic})
	for _, sgn in {-1, 1} do
		local r = part({Parent = m, Size = Vector3.new(w + 2, 1, d / 2 + 2), Color = roof, Material = Enum.Material.Slate})
		r.CFrame = CFrame.new(x, h + d / 4 - 0.3, z + sgn * d / 4) * CFrame.Angles(math.rad(-30 * sgn), 0, 0)
	end
	part({Parent = m, Size = Vector3.new(4, 7, 0.4), Position = Vector3.new(x, 3.5, z + d / 2 + 0.2), Color = Color3.fromRGB(90, 60, 35), Material = Enum.Material.Wood})
	for _, ox in {-w / 3, w / 3} do
		part({Parent = m, Size = Vector3.new(3, 3, 0.3), Position = Vector3.new(x + ox, h * 0.6, z + d / 2 + 0.15), Color = Color3.fromRGB(150, 200, 230), Material = Enum.Material.Glass, Transparency = 0.2})
	end
end
house(-30, -10, 18, 14, 11, Color3.fromRGB(230, 220, 200), Color3.fromRGB(170, 40, 35))
house(-32, 60, 16, 16, 10, Color3.fromRGB(200, 205, 215), Color3.fromRGB(60, 70, 120))
house(32, -20, 20, 14, 12, Color3.fromRGB(165, 55, 45), Color3.fromRGB(70, 60, 55), Enum.Material.Brick)
house(34, 62, 14, 14, 9, Color3.fromRGB(240, 235, 180), Color3.fromRGB(180, 50, 40))
house(-36, -60, 18, 16, 12, Color3.fromRGB(180, 190, 170), Color3.fromRGB(110, 80, 50))
house(36, -70, 16, 14, 10, Color3.fromRGB(215, 120, 60), Color3.fromRGB(80, 80, 80))
local function free(x, z, r)
	for _, b in blocked do
		if math.abs(x - b[1]) < b[3] + r and math.abs(z - b[2]) < b[4] + r then return false end
	end
	return true
end
local function spot(r, xr, zr)
	for _ = 1, 200 do
		local x, z = rng:NextNumber(-xr, xr), rng:NextNumber(-zr, zr)
		if free(x, z, r) then table.insert(blocked, {x, z, r, r}); return x, z end
	end
	return 0, 0
end

-- trees, lamps, the red car, a red sign
for _ = 1, 40 do
	local x, z = rng:NextNumber(-140, 140), rng:NextNumber(-140, 140)
	if math.abs(x) > 12 and math.abs(z - 30) > 12 and free(x, z, 2) then
		table.insert(blocked, {x, z, 1.5, 1.5})
		local h = rng:NextNumber(6, 12)
		part({Size = Vector3.new(h, 1.6, 1.6), CFrame = CFrame.new(x, h / 2, z) * CFrame.Angles(0, 0, math.rad(90)), Color = Color3.fromRGB(100, 70, 40), Material = Enum.Material.Wood}, Enum.PartType.Cylinder)
		local s = rng:NextNumber(7, 12)
		part({Size = Vector3.new(s, s, s), Position = Vector3.new(x, h + s / 3, z), Color = Color3.fromRGB(40 + rng:NextInteger(0, 40), 110 + rng:NextInteger(0, 50), 40), Material = Enum.Material.Grass, CanCollide = false}, Enum.PartType.Ball)
	end
end
for _, z in {-80, -40, 0, 40, 80} do
	part({Size = Vector3.new(0.5, 12, 0.5), Position = Vector3.new(10, 6, z), Color = Color3.fromRGB(40, 40, 40), Material = Enum.Material.Metal})
	part({Size = Vector3.new(1.5, 1.5, 1.5), Position = Vector3.new(10, 12, z), Color = Color3.fromRGB(255, 240, 180), Material = Enum.Material.Neon}, Enum.PartType.Ball)
end
local car = Instance.new("Model"); car.Name = "Car"; car.Parent = folder
part({Parent = car, Size = Vector3.new(6, 2.5, 12), Position = Vector3.new(4, 1.9, -40), Color = Color3.fromRGB(200, 30, 30)})
part({Parent = car, Size = Vector3.new(5.6, 2, 6), Position = Vector3.new(4, 4, -40.5), Color = Color3.fromRGB(200, 30, 30)})
part({Size = Vector3.new(5, 3, 0.4), Position = Vector3.new(-14, 6, 20), Color = Color3.fromRGB(210, 30, 30)})
part({Size = Vector3.new(0.4, 5, 0.4), Position = Vector3.new(-14, 2.5, 20), Color = Color3.fromRGB(60, 60, 60)})

-- wooden crates: decoys that look a bit like packages but aren't
for i = 1, 22 do
	local s = rng:NextNumber(2.2, 4)
	local x, z = spot(s, 60, 110)
	part({Size = Vector3.new(s, s, s), CFrame = CFrame.new(x, s / 2, z) * CFrame.Angles(0, rng:NextNumber(0, 3), 0), Color = Color3.fromRGB(150, 110, 60), Material = Enum.Material.WoodPlanks})
end

-- packages: cardboard boxes with tape and a white label
local packages = Instance.new("Folder"); packages.Name = "Packages"; packages.Parent = workspace
-- What a game shows when something happens: a line of text for two seconds
local function toast(player, text)
	local gui = Instance.new("ScreenGui"); gui.Name = "Toast"; gui.ResetOnSpawn = false
	local l = Instance.new("TextLabel"); l.Size = UDim2.fromScale(0.4, 0.08); l.Position = UDim2.fromScale(0.3, 0.2)
	l.BackgroundTransparency = 0.3; l.BackgroundColor3 = Color3.fromRGB(20, 20, 20); l.TextColor3 = Color3.fromRGB(255, 255, 255)
	l.TextScaled = true; l.Font = Enum.Font.GothamBold; l.Text = text; l.Parent = gui
	gui.Parent = player:FindFirstChildOfClass("PlayerGui")
	task.delay(2, function() gui:Destroy() end)
end
local function package(i, x, z)
	local m = Instance.new("Model"); m.Name = "Package" .. i
	local cf = CFrame.new(x, 0.8, z) * CFrame.Angles(0, rng:NextNumber(0, math.pi), 0)
	local body = part({Parent = m, Name = "Body", Size = Vector3.new(2.2, 1.6, 1.8), CFrame = cf, Color = Color3.fromRGB(196, 158, 108), Material = Enum.Material.SmoothPlastic})
	part({Parent = m, Size = Vector3.new(0.5, 1.62, 1.82), CFrame = cf, Color = Color3.fromRGB(225, 205, 160), Material = Enum.Material.SmoothPlastic})
	part({Parent = m, Size = Vector3.new(0.7, 0.5, 0.05), CFrame = cf * CFrame.new(0.6, 0.2, 0.91), Color = Color3.fromRGB(245, 245, 245), Material = Enum.Material.SmoothPlastic})
	m.PrimaryPart = body
	CS:AddTag(m, "package")
	if MODE == "play" then
		local p = Instance.new("ProximityPrompt")
		p.ActionText = "Pick up"; p.ObjectText = "Package"; p.KeyboardKeyCode = Enum.KeyCode.E
		p.MaxActivationDistance = 9; p.RequiresLineOfSight = false; p.HoldDuration = 0
		p.Parent = body
		p.Triggered:Connect(function(player)
			player:SetAttribute("Carried", (player:GetAttribute("Carried") or 0) + 1)
			out(string.format("pickup name=%s carried=%d", m.Name, player:GetAttribute("Carried")))
			toast(player, string.format("Picked up a package (carrying %d)", player:GetAttribute("Carried")))
			m:Destroy()
		end)
	end
	m.Parent = packages
end
local npack = MODE == "play" and 6 or 16
for i = 1, npack do
	local x, z = spot(2, 55, 100)
	package(i, x, z)
end

-- drop-off counters: a table, posts, a striped awning and a sign
local function counter(x, z, yaw, awning, name)
	table.insert(blocked, {x, z, 6, 6})
	local m = Instance.new("Model"); m.Name = name
	local cf = CFrame.new(x, 0, z) * CFrame.Angles(0, yaw, 0)
	local top = part({Parent = m, Name = "Top", Size = Vector3.new(9, 0.4, 3.2), CFrame = cf * CFrame.new(0, 3.3, 0), Color = Color3.fromRGB(120, 80, 45), Material = Enum.Material.Wood})
	part({Parent = m, Size = Vector3.new(9, 3.1, 0.3), CFrame = cf * CFrame.new(0, 1.55, 1.45), Color = Color3.fromRGB(235, 230, 215)})
	for _, ox in {-4.3, 4.3} do
		part({Parent = m, Size = Vector3.new(0.4, 8, 0.4), CFrame = cf * CFrame.new(ox, 4, -1.4), Color = Color3.fromRGB(80, 60, 40), Material = Enum.Material.Wood})
	end
	for k = 0, 5 do
		part({Parent = m, Size = Vector3.new(1.5, 0.3, 4), CFrame = cf * CFrame.new(-3.75 + k * 1.5, 7.6, -0.4) * CFrame.Angles(math.rad(-12), 0, 0), Color = (k % 2 == 0) and awning or Color3.fromRGB(245, 245, 245)})
	end
	local sign = part({Parent = m, Size = Vector3.new(6, 1.4, 0.2), CFrame = cf * CFrame.new(0, 6.4, -1.4), Color = Color3.fromRGB(250, 250, 240)})
	local g = Instance.new("SurfaceGui"); g.Face = Enum.NormalId.Front; g.Parent = sign
	local t = Instance.new("TextLabel"); t.Size = UDim2.fromScale(1, 1); t.BackgroundTransparency = 1; t.Text = "DROP-OFF"; t.TextScaled = true
	t.Font = Enum.Font.GothamBold; t.TextColor3 = Color3.fromRGB(40, 40, 40); t.Parent = g
	m.PrimaryPart = top
	CS:AddTag(m, "counter")
	if MODE == "play" then
		local p = Instance.new("ProximityPrompt")
		p.ActionText = "Drop off"; p.ObjectText = "Counter"; p.KeyboardKeyCode = Enum.KeyCode.E
		p.MaxActivationDistance = 10; p.RequiresLineOfSight = false; p.HoldDuration = 0
		p.Parent = top
		p.Triggered:Connect(function(player)
			local c = player:GetAttribute("Carried") or 0
			player:SetAttribute("Delivered", (player:GetAttribute("Delivered") or 0) + c)
			player:SetAttribute("Carried", 0)
			out(string.format("deliver n=%d delivered=%d", c, player:GetAttribute("Delivered")))
			toast(player, c > 0 and string.format("Delivered %d (total %d)", c, player:GetAttribute("Delivered")) or "Nothing to deliver")
		end)
	end
	m.Parent = workspace
end
if MODE == "play" then
	counter(-16, 8, math.rad(90), Color3.fromRGB(30, 120, 200), "Counter")
else
	counter(-16, 8, math.rad(90), Color3.fromRGB(30, 120, 200), "Counter1")
	counter(18, -45, math.rad(-90), Color3.fromRGB(200, 40, 40), "Counter2")
	counter(-20, 90, math.rad(rng:NextNumber(0, 6)), Color3.fromRGB(40, 150, 60), "Counter3")
end

-- characters
local npcs = Instance.new("Folder"); npcs.Name = "NPCs"; npcs.Parent = workspace
local skins = {Color3.fromRGB(255, 204, 153), Color3.fromRGB(234, 184, 146), Color3.fromRGB(160, 110, 80), Color3.fromRGB(105, 64, 40), Color3.fromRGB(245, 205, 48)}
local shirts = {Color3.fromRGB(200, 30, 30), Color3.fromRGB(30, 80, 200), Color3.fromRGB(40, 150, 60), Color3.fromRGB(230, 200, 40), Color3.fromRGB(30, 30, 30), Color3.fromRGB(240, 240, 240)}
local pants = {Color3.fromRGB(40, 50, 90), Color3.fromRGB(30, 30, 30), Color3.fromRGB(110, 90, 60)}
local nnpc = MODE == "play" and 10 or 18
for i = 1, nnpc do
	local d = Instance.new("HumanoidDescription")
	local skin = skins[rng:NextInteger(1, #skins)]
	d.HeadColor = skin; d.LeftArmColor = skin; d.RightArmColor = skin
	d.TorsoColor = shirts[rng:NextInteger(1, #shirts)]
	local leg = pants[rng:NextInteger(1, #pants)]
	d.LeftLegColor = leg; d.RightLegColor = leg
	local ok, m = pcall(function() return Players:CreateHumanoidModelFromDescription(d, Enum.HumanoidRigType.R15) end)
	if ok and m then
		m.Name = "Person" .. i
		m:FindFirstChildOfClass("Humanoid").DisplayDistanceType = Enum.HumanoidDisplayDistanceType.None
		local x, z = spot(2, 65, 120)
		m:PivotTo(CFrame.new(x, 2.95, z) * CFrame.Angles(0, rng:NextNumber(0, math.pi * 2), 0))
		CS:AddTag(m, "person")
		if MODE ~= "play" then
			for _, p in m:GetDescendants() do if p:IsA("BasePart") then p.Anchored = true end end
		end
		m.Parent = npcs
		if MODE == "play" then
			local hum = m:FindFirstChildOfClass("Humanoid"); hum.WalkSpeed = 6
			task.spawn(function()
				local home = Vector3.new(x, 0, z)
				while m.Parent do
					hum:MoveTo(home + Vector3.new(rng:NextNumber(-12, 12), 0, rng:NextNumber(-12, 12)))
					task.wait(rng:NextNumber(3, 6))
				end
			end)
		end
	else
		out("error npc " .. tostring(m))
	end
end
out("built mode=" .. MODE .. " n=" .. #npcs:GetChildren())
`;

// label mode: views around tagged objects, ground truth for each one in view.
const labeller = String.raw`
local CS = game:GetService("CollectionService")
local Players = game:GetService("Players")
local cam = workspace.CurrentCamera
local player = Players.LocalPlayer
local TAGS = {"person", "package", "counter"}
local SEED, NVIEWS = __SEED__, __NVIEWS__
repeat task.wait(0.2) until #CS:GetTagged("person") >= 10 and #CS:GetTagged("counter") >= 1
task.wait(2)
if player.Character then player.Character:Destroy() end
local gui = Instance.new("ScreenGui"); gui.IgnoreGuiInset = true; gui.Parent = player:WaitForChild("PlayerGui")
for _, a in {0, 1} do
	local f = Instance.new("Frame"); f.Size = UDim2.fromOffset(12, 12); f.AnchorPoint = Vector2.new(a, a)
	f.Position = UDim2.fromScale(a, a); f.BackgroundColor3 = Color3.fromRGB(255, 0, 255); f.BorderSizePixel = 0; f.Parent = gui
end
cam.CameraType = Enum.CameraType.Scriptable
cam.FieldOfView = 70
cam.CFrame = CFrame.lookAt(Vector3.new(0, 30, 150), Vector3.new(0, 0, 0))
task.wait(1)
local vp = cam.ViewportSize
print(string.format("CUBENCH calib vp=%dx%d", vp.X, vp.Y))
task.wait(2.5)
gui:Destroy()
-- Every tagged object, gathered again at each view: with streaming, a list taken once can miss
-- objects that arrive later, leaving real ones unlabelled (streaming is off too, for this reason)
local function tagged()
	local all = {}
	for _, tag in TAGS do for _, o in CS:GetTagged(tag) do table.insert(all, {tag, o}) end end
	return all
end
local vr = Random.new(SEED + 1000)
local params = RaycastParams.new(); params.FilterType = Enum.RaycastFilterType.Exclude
local corners = {}
for _, x in {-1, 1} do for _, y in {-1, 1} do for _, z in {-1, 1} do table.insert(corners, Vector3.new(x, y, z)) end end end
for k = 1, NVIEWS do
	local all = tagged()
	-- Mostly what a walking player sees: eye height 3.5-6, close (to arrival) or far, looking ahead
	-- with some pitch; a few views from higher up.
	-- Aim at each class about equally often (there are far fewer counters than people), so the
	-- rare class gets enough views, close up and far
	local want = TAGS[vr:NextInteger(1, #TAGS)]
	local pool = {}
	for _, e in all do if e[1] == want then table.insert(pool, e) end end
	if #pool == 0 then pool = all end
	local t = pool[vr:NextInteger(1, #pool)][2]:GetPivot().Position
	local dist = vr:NextNumber() < 0.45 and vr:NextNumber(3, 12) or vr:NextNumber(12, 80)
	local ang = vr:NextNumber(0, math.pi * 2)
	local eyeY = vr:NextNumber() < 0.85 and vr:NextNumber(3.5, 6) or vr:NextNumber(6, 16)
	local eye = Vector3.new(t.X + math.cos(ang) * dist, eyeY, t.Z + math.sin(ang) * dist)
	local look = t + Vector3.new(vr:NextNumber(-0.3, 0.3) * dist, vr:NextNumber(-1, 2.5), vr:NextNumber(-0.3, 0.3) * dist)
	cam.CFrame = CFrame.lookAt(eye, look)
	task.wait(0.6)
	local parts = {string.format("view k=%d", k)}
	for _, e in all do
		local tag, o = e[1], e[2]
		local list = o:IsA("BasePart") and {o} or {}
		if #list == 0 then for _, p in o:GetDescendants() do if p:IsA("BasePart") and p.Name ~= "HumanoidRootPart" and p.Transparency < 1 then table.insert(list, p) end end end
		local x0, y0, x1, y1, front = math.huge, math.huge, -math.huge, -math.huge, false
		local samples, seen = 0, 0
		params.FilterDescendantsInstances = {o}
		for _, p in list do
			local h = p.Size / 2
			for _, c in corners do
				local s = cam:WorldToViewportPoint((p.CFrame * CFrame.new(h * c)).Position)
				if s.Z > 0 then
					front = true
					x0 = math.min(x0, s.X); y0 = math.min(y0, s.Y); x1 = math.max(x1, s.X); y1 = math.max(y1, s.Y)
				end
			end
			-- visibility: of the centre and four points part-way to the corners, those on screen, the
			-- share not blocked by something else
			for _, c in {Vector3.zero, Vector3.new(0.6, 0.6, 0), Vector3.new(-0.6, 0.6, 0), Vector3.new(0.6, -0.6, 0), Vector3.new(-0.6, -0.6, 0)} do
				local w = (p.CFrame * CFrame.new(h * c)).Position
				local s = cam:WorldToViewportPoint(w)
				-- Only points on screen count: a big object partly out of view isn't "hidden"
				if s.Z > 0 and s.X >= 0 and s.Y >= 0 and s.X <= vp.X and s.Y <= vp.Y then
					samples += 1
					if not workspace:Raycast(cam.CFrame.Position, w - cam.CFrame.Position, params) then seen += 1 end
				end
			end
		end
		if front and x1 > 0 and y1 > 0 and x0 < vp.X and y0 < vp.Y then
			local d = (o:GetPivot().Position - cam.CFrame.Position).Magnitude
			table.insert(parts, string.format("%s:%s=%.0f,%.0f,%.0f,%.0f,%.2f,%.1f", tag, o.Name, x0, y0, x1, y1, seen / math.max(1, samples), d))
		end
	end
	-- Studio's log cuts a line at about 940 characters: the boxes go out a few to a line first, then
	-- the view line that says they're all out
	for i = 2, #parts, 6 do
		print(string.format("CUBENCH obj k=%d ", k) .. table.concat(parts, " ", i, math.min(#parts, i + 5)))
	end
	print("CUBENCH " .. parts[1])
	task.wait(0.8)
end
print("CUBENCH done")
`;

// play mode: report what the game sees, in the same "state" format as bench/fps (so its Studio
// control can capture the mouse and face a view), plus position and the job's progress.
const player = String.raw`
local Players = game:GetService("Players")
local UIS = game:GetService("UserInputService")
local RunService = game:GetService("RunService")
local player = Players.LocalPlayer
local cam = workspace.CurrentCamera
local function out(s) print("CUBENCH " .. s) end
local sumX, sumY, moves = 0, 0, 0
UIS.InputChanged:Connect(function(io)
	if io.UserInputType == Enum.UserInputType.MouseMovement then
		sumX += io.Delta.X; sumY += io.Delta.Y; moves += 1
	end
end)
-- How many of a tag the player could see from here (within 90 studs, nothing in between), in any
-- direction: what walk_to can find by turning around, as against what needs walking around things
local CS = game:GetService("CollectionService")
local sightParams = RaycastParams.new(); sightParams.FilterType = Enum.RaycastFilterType.Exclude
local function inSight(tag)
	local n = 0
	local from = cam.CFrame.Position
	for _, o in CS:GetTagged(tag) do
		if o:IsDescendantOf(workspace) then
			local pos = o:GetPivot().Position
			if (pos - from).Magnitude < 90 then
				sightParams.FilterDescendantsInstances = {o, player.Character}
				-- its middle or its top
				for _, up in {0.5, 2.5} do
					local to = pos + Vector3.new(0, up, 0)
					if not workspace:Raycast(from, to - from, sightParams) then n += 1; break end
				end
			end
		end
	end
	return n
end
-- How far the nearest of a tag is (studs), to tell a walk that stopped at a lookalike
local function nearest(tag)
	local best = 999
	local root = player.Character and player.Character:FindFirstChild("HumanoidRootPart")
	if not root then return best end
	for _, o in CS:GetTagged(tag) do
		if o:IsDescendantOf(workspace) then
			local v = o:GetPivot().Position - root.Position
			best = math.min(best, Vector3.new(v.X, 0, v.Z).Magnitude)
		end
	end
	return best
end
local function state()
	local _, yaw, _ = cam.CFrame:ToEulerAnglesYXZ()
	local pitch = math.asin(cam.CFrame.LookVector.Y)
	local vp = cam.ViewportSize
	local m = UIS:GetMouseLocation()
	local root = player.Character and player.Character:FindFirstChild("HumanoidRootPart")
	local p = root and root.Position or Vector3.zero
	return string.format("state yaw=%.3f pitch=%.3f dx=%d dy=%d n=%d vp=%dx%d mouse=%d,%d lock=%d x=%.1f z=%.1f carried=%d delivered=%d packages=%d seepackage=%d seecounter=%d nearpackage=%.0f nearcounter=%.0f",
		math.deg(yaw), math.deg(pitch), sumX, sumY, moves, vp.X, vp.Y, m.X, m.Y, UIS.MouseBehavior.Value, p.X, p.Z,
		player:GetAttribute("Carried") or 0, player:GetAttribute("Delivered") or 0, #workspace.Packages:GetChildren(), inSight("package"), inSight("counter"), nearest("package"), nearest("counter"))
end
player.CharacterAdded:Wait()
task.wait(0.5)
out(string.format("ready vp=%dx%d", cam.ViewportSize.X, cam.ViewportSize.Y))
local last, lastAt = "", 0
RunService.RenderStepped:Connect(function()
	local now = os.clock()
	if now - lastAt < 0.1 then return end
	local s = state()
	if s ~= last then last, lastAt = s, now; out(s) end
end)
`;

const esc = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** Where the player starts in play mode, facing -Z: between the houses, the counter to the left. */
export const spawn = [0, 0.5, 15];

export function placeXml({mode = 'play', seed = 1, nviews = 0} = {}) {
	const fill = (s) => s.replaceAll('__MODE__', mode).replaceAll('__SEED__', String(seed)).replaceAll('__NVIEWS__', String(nviews));
	const client = mode === 'play' ? player : labeller;
	const starter = mode === 'play'
		? '<token name="CameraMode">1</token><float name="CharacterWalkSpeed">16</float>'
		: '';
	const spawnItem = mode === 'play'
		? `<Item class="SpawnLocation" referent="RBX9"><Properties><string name="Name">SpawnLocation</string><bool name="Anchored">true</bool><bool name="Neutral">true</bool><int name="Duration">0</int>
<CoordinateFrame name="CFrame"><X>${spawn[0]}</X><Y>${spawn[1]}</Y><Z>${spawn[2]}</Z><R00>1</R00><R01>0</R01><R02>0</R02><R10>0</R10><R11>1</R11><R12>0</R12><R20>0</R20><R21>0</R21><R22>1</R22></CoordinateFrame>
<Vector3 name="size"><X>6</X><Y>1</Y><Z>6</Z></Vector3><Color3uint8 name="Color3uint8">4284506208</Color3uint8></Properties></Item>`
		: '';
	return `<roblox version="4">
<Item class="Workspace" referent="RBX8"><Properties><string name="Name">Workspace</string><bool name="StreamingEnabled">false</bool></Properties>${spawnItem}</Item>
<Item class="Lighting" referent="RBX1"><Properties><string name="Name">Lighting</string><token name="Technology">1</token><float name="ClockTime">14.5</float><bool name="GlobalShadows">true</bool></Properties></Item>
<Item class="ServerScriptService" referent="RBX2"><Properties><string name="Name">ServerScriptService</string></Properties>
<Item class="Script" referent="RBX3"><Properties><string name="Name">World</string><ProtectedString name="Source">${esc(fill(world))}</ProtectedString></Properties></Item>
</Item>
<Item class="StarterPlayer" referent="RBX4"><Properties><string name="Name">StarterPlayer</string>${starter}</Properties>
<Item class="StarterPlayerScripts" referent="RBX5"><Properties><string name="Name">StarterPlayerScripts</string></Properties>
<Item class="LocalScript" referent="RBX6"><Properties><string name="Name">Client</string><ProtectedString name="Source">${esc(fill(client))}</ProtectedString></Properties></Item>
</Item></Item>
</roblox>
`;
}

export function writePlace(path, options) {
	writeFileSync(path, placeXml(options));
	return path;
}
