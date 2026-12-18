---
published: true
layout: project
title: BLOONVR
role: "Gameplay Programmer / Technical Artist"        
engine: "Unity"                                          
languages: HLSL, C#                                   
project_type: "School project (Yrgo)"            # School project / Game jam / Solo project / Released
team:
  Programmers: "Me, [Niklas Fischer](https://github.com/sweFisch), [Otto Wendt](https://github.com/Hallon14), [Ludvig Orvegård](https://github.com/Orvegaard)"
duration: "4 weeks, spring 2026"
platform: "VR (Meta Quest 3)"
github_url: https://github.com/Gibraltar-ops/VRProject2026
media: /images/Bloonsvr1.png
media_alt: First-person view in VR holding a seagull bazooka, with an opponent's balloon basket, seagulls and large stylised clouds in the sky
---

## About the Project

BLOONVR is a VR game where you try to get as high up as possible with your balloon. You have to juggle blowing up new balloons while using a pistol and a seagull bazooka to shoot down your opponents' balloons, and the seagulls that try to pop yours. It was a school project that we kept internal, so it's not on itch. My focus was the clouds, the sense of height and the sound. The clouds and the height were both the hardest part and what I'm most happy with.

## What I did

- Wrote a cloud shader in HLSL that paints a shaded cloud that moves and changes shape, and gets less transparent the further up into it you get.
- Wrote custom HLSL to curve the horizon so the world feels like a globe, instead of a square edge below you. Together with distance fog, it made the horizon believable.
- Made the illusion of height: the player never moves from the origin. Instead the ground moves down and scales down the higher you get, while the cloud base moves closer and scales up.
- Kept movement close to the player to a minimum to avoid motion sickness.
- Did the sound and haptics: wind that changes when you're falling, balloon pops, guns, seagulls and music, plus haptics in the controllers when you're in free fall.

<figure>
  <video src="/images/BloonVRCloud.mp4" autoplay muted loop playsinline preload="metadata" aria-label="The raymarched clouds moving and changing shape in the sky"></video>
  <figcaption>The cloud shader in motion.</figcaption>
</figure>

<figure>
  <img src="/images/BloonVRShaderGraph.png" alt="Unity Shader Graph where the SDF volume, world position, main light, sun colour, camera position and cloud colour settings feed a RaymarchCloud custom function that outputs the cloud colour and alpha">
  <figcaption>The Shader Graph only passes values in. The cloud itself is drawn by the RaymarchCloud custom function, written in HLSL.</figcaption>
</figure>

## Code

The cloud is a box in the world, and the shape inside it is stored as a signed distance field in a 3D texture. For every pixel I send a ray from the camera through the box and step along it. The camera position comes in from the graph, so each eye gets the right position in VR. When the ray is far away from the cloud it can take a big jump based on the distance in the SDF, and once it gets close it switches to small steps and starts adding up density. I add a bit of sin and cos noise that moves over time to the distance, which is what makes the edges wobble and change shape. For the light I take one extra sample a little bit toward the sun. If that point is outside the cloud the step counts as lit, otherwise it ends up in shadow. At the end the alpha comes from the total density, and the colour is blended between the shadow colour and the sun colour depending on how much of the cloud was lit.

```hlsl
[loop]
for (int i = 0; i < maxSteps; i++)
{
    if (distanceTraveled > tFar)
    {
        break;
    }

    float3 currentPos = rayOrigin + (rayDir * distanceTraveled);
    float3 uvw = currentPos + 0.5;

    // (bounds check and the soft fade at the box edges left out here)

    float sdfDistance = SAMPLE_TEXTURE3D_LOD(_SDF_Volume, sampler_LinearClamp, uvw, 0).r;

    float timeVal = _Time.y * 0.15;
    float3 noiseCoord = currentPos * 8.0 + float3(timeVal, timeVal * 0.5, timeVal);
    float proceduralNoise = (sin(noiseCoord.x) * cos(noiseCoord.y) * sin(noiseCoord.z)) * 0.04;
    float fluffySdf = sdfDistance + proceduralNoise;

    if (fluffySdf < 0.03)
    {
        float densityStep = 0.4;

        float3 lightSamplePos = uvw + (lightDir * 0.05);
        float lightSdf = SAMPLE_TEXTURE3D_LOD(_SDF_Volume, sampler_LinearClamp, lightSamplePos, 0).r;

        float shadowFactor = saturate(lightSdf * 3.0);

        float currentStepDensity = (densityStep * (shadowFactor + 0.2)) * boxFade;
        totalDensity += currentStepDensity;

        float stepLight = (shadowFactor * densityStep) * boxFade;
        accumulatedLighting += stepLight;

        distanceTraveled += 0.015;

        if (totalDensity >= 1.0) break;
    }
    else
    {
        distanceTraveled += max(fluffySdf * 0.25, 0.01);
    }
}

cloudAlpha = saturate(pow(totalDensity, 0.7));
float lightingFactor = saturate(accumulatedLighting / (totalDensity + 0.001));
float3 baseCloudColor = lerp(ambientShadowColor, sunLitColor, lightingFactor);
```

<!-- TODO: sections to fill in, then remove the comment markers around them.
     (HTML comments are hidden on the page but visible in the page source.)

## Technical focus: Clouds in HLSL

Problem, what you did, and the result. A before/after image works well here.

![Same view with and without the cloud shader](/images/bloonvr_clouds_before_after.webp)

## Technical focus: Sense of height

How you made the height feel real in VR (and how you avoided motion sickness, if relevant).

## What I learned

One or two sentences: what you would do differently next time.
-->
