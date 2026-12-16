CXX      ?= g++
CXXFLAGS ?= -O3 -DNDEBUG -march=native -std=c++20 -Wall -Wextra -Wno-unused-parameter
LDFLAGS  ?= -pthread -fopenmp
LDLIBS   ?= -lz -lzstd

SRC := src/main.cpp src/build.cpp src/gen.cpp src/probe.cpp src/path.cpp src/index.cpp src/diff.cpp
OBJ := $(SRC:.cpp=.o)

all: wtb

wtb: $(OBJ)
	$(CXX) $(CXXFLAGS) $(LDFLAGS) -fopenmp -o $@ $(OBJ) $(LDLIBS)

src/%.o: src/%.cpp src/common.hpp src/commands.hpp
	$(CXX) $(CXXFLAGS) -fopenmp -c -o $@ $<

clean:
	rm -f $(OBJ) wtb

.PHONY: all clean
