// Copyright 2026 wasm-dolphin contributors
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Runs random vertex formats through VertexLoaderType::Compare, which alerts when the
// columnar and generic loaders disagree. Built by tools/test-vertex-loaders.mjs.

#include <array>
#include <bit>
#include <cstdio>
#include <cstring>
#include <memory>
#include <random>
#include <vector>

#include <fmt/format.h>

#include "Common/CommonTypes.h"
#include "Common/EnumMap.h"
#include "Common/MsgHandler.h"
#include "VideoCommon/CPMemory.h"
#include "VideoCommon/GraphicsModSystem/Config/GraphicsMod.h"
#include "VideoCommon/GraphicsModSystem/Config/GraphicsModGroup.h"
#include "VideoCommon/VertexLoaderBase.h"
#include "VideoCommon/VideoConfig.h"

VideoConfig g_ActiveConfig;
CPState g_main_cp_state;

// Required to link g_ActiveConfig.
GraphicsModGroupConfig::~GraphicsModGroupConfig() = default;

namespace VertexLoaderManager
{
Common::EnumMap<u8*, CPArray::TexCoord7> cached_arraybases;
std::array<std::array<float, 4>, 3> position_cache;
std::array<u32, 3> position_matrix_index_cache;
std::array<float, 4> normal_cache;
std::array<float, 4> tangent_cache;
std::array<float, 4> binormal_cache;
}  // namespace VertexLoaderManager

static int s_alerts = 0;

namespace Common
{
// The loaders report disagreements and unsupported formats as alerts.
bool MsgAlertFmtImpl(bool /* yes_no */, MsgType /* style */, Log::LogType /* log_type */,
                     const char* file, int line, fmt::string_view format,
                     const fmt::format_args& args)
{
  if (s_alerts++ == 0)
    std::fprintf(stderr, "%s:%d: %s\n", file, line, fmt::vformat(format, args).c_str());
  return true;
}
}  // namespace Common

namespace
{
constexpr u32 FORMATS = 20000;
constexpr u32 MAX_RUN = 64;
constexpr u32 MAX_ARRAY_STRIDE = 32;
// Enough for the largest 16-bit index plus the attribute it points to.
constexpr u32 ARRAY_BYTES = 0x10000 * MAX_ARRAY_STRIDE + 256;
constexpr u32 COLOR_FORMATS = 6;
constexpr u32 TEX_FORMATS = 5;

constexpr u32 VTX_DESC_LOW_BITS = 0x1FFFF;
constexpr u32 VTX_DESC_HIGH_BITS = 0xFFFF;
constexpr u32 MATRIX_INDEX_BITS = 0x1FF;

std::mt19937 s_random(0x574949);

void FillRandom(std::vector<u8>& bytes)
{
  for (u8& byte : bytes)
    byte = static_cast<u8>(s_random());
}

// Half of the formats have few attributes, to cover the loaders' special cases.
TVtxDesc RandomVtxDesc(bool sparse)
{
  TVtxDesc desc;
  desc.low.Hex = s_random() & VTX_DESC_LOW_BITS;
  desc.high.Hex = s_random() & VTX_DESC_HIGH_BITS;
  if (sparse)
  {
    desc.low.Hex &= s_random();
    desc.high.Hex &= s_random();
  }
  if (desc.low.Position == VertexComponentFormat::NotPresent)
    desc.low.Position = static_cast<VertexComponentFormat>(1 + s_random() % 3);
  return desc;
}

VAT RandomVat()
{
  VAT vat;
  vat.g0.Hex = s_random();
  vat.g1.Hex = s_random();
  vat.g2.Hex = s_random();
  // The generic loader rejects color formats past RGBA8888 and texture coordinate formats
  // past Float. It reads such positions and normals as floats, so those stay.
  vat.g0.Color0Comp = static_cast<ColorFormat>(s_random() % COLOR_FORMATS);
  vat.g0.Color1Comp = static_cast<ColorFormat>(s_random() % COLOR_FORMATS);
  const auto tex_format = [] { return static_cast<ComponentFormat>(s_random() % TEX_FORMATS); };
  vat.g0.Tex0CoordFormat = tex_format();
  vat.g1.Tex1CoordFormat = tex_format();
  vat.g1.Tex2CoordFormat = tex_format();
  vat.g1.Tex3CoordFormat = tex_format();
  vat.g1.Tex4CoordFormat = tex_format();
  vat.g2.Tex5CoordFormat = tex_format();
  vat.g2.Tex6CoordFormat = tex_format();
  vat.g2.Tex7CoordFormat = tex_format();
  return vat;
}

// A position index of all ones makes the loaders drop the vertex.
void SkipOneVertex(const TVtxDesc& desc, u32 vertex_size, std::vector<u8>& vertices)
{
  const u32 index_size = desc.low.Position == VertexComponentFormat::Index16 ? 2 : 1;
  const u32 index_offset = std::popcount(desc.low.Hex & MATRIX_INDEX_BITS);
  const u32 vertex = s_random() % (vertices.size() / vertex_size);
  std::memset(&vertices[vertex * vertex_size + index_offset], 0xFF, index_size);
}
}  // Anonymous namespace

int main()
{
  g_ActiveConfig.vertex_loader_type = VertexLoaderType::Compare;

  std::vector<u8> arrays(ARRAY_BYTES);
  FillRandom(arrays);

  u64 vertices_loaded = 0;
  for (u32 format = 0; format < FORMATS; format++)
  {
    const TVtxDesc desc = RandomVtxDesc(format % 2 == 1);
    const VAT vat = RandomVat();
    const std::unique_ptr<VertexLoaderBase> loader =
        VertexLoaderBase::CreateVertexLoader(desc, vat);

    for (auto& base : VertexLoaderManager::cached_arraybases)
      base = arrays.data() + s_random() % 64;
    for (u32& stride : g_main_cp_state.array_strides)
      stride = 1 + s_random() % MAX_ARRAY_STRIDE;

    const u32 count = 1 + s_random() % MAX_RUN;
    // The loaders read up to four bytes past an attribute, like Dolphin's JIT ones.
    std::vector<u8> vertices(count * loader->m_vertex_size + 4);
    FillRandom(vertices);
    if (IsIndexed(desc.low.Position) && s_random() % 4 == 0)
      SkipOneVertex(desc, loader->m_vertex_size, vertices);

    // Four spare bytes, the same margin the comparing loader gives its own buffers.
    std::vector<u8> loaded(count * loader->m_native_vtx_decl.stride + 4);
    loader->RunVertices(vertices.data(), loaded.data(), static_cast<int>(count));
    vertices_loaded += count;
  }

  if (s_alerts != 0)
  {
    std::fprintf(stderr, "vertex loaders: %d alerts over %u formats (the first is above)\n",
                 s_alerts, FORMATS);
    return 1;
  }
  std::printf("vertex loaders: %u formats, %llu vertices, no difference\n", FORMATS,
              static_cast<unsigned long long>(vertices_loaded));
  return 0;
}
