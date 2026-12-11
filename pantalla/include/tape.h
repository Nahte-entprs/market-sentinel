#pragma once

#include <stddef.h>
#include <stdint.h>

// 1 = la cinta cambió, 0 = no es una cotización, -1 = línea inválida.
int tape_apply(const char *line);

// Si `symbol` fue el último en quitarse, copia el que quedó al lado. 1 = hay sucesor.
int tape_successor(const char *symbol, char *next, size_t cap);

static constexpr int TAPE_SLOTS = 96;

struct TapeRow {
  char symbol[12];
  char price[16];
  char change[12];
  char volume[32];
  char macro[80];
  char signal[64];
  int32_t t0;
  int32_t t1;
  float level;
  uint8_t n;
  uint8_t slot[TAPE_SLOTS];
  float px[TAPE_SLOTS];
  float vl[TAPE_SLOTS];
  float va[TAPE_SLOTS];
};

int tape_count();
const TapeRow *tape_at(int index);
